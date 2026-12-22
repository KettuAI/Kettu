// An added Google Antigravity agent keeps its own sign-in: its process takes the agent's folder
// with `--gemini-dir` and keeps agy's token in a file there, never in the keychain entry the
// default agent and the user's terminal `agy` share.

import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from '../agents'
import { ANTIGRAVITY } from '../agents/antigravity'
import {
  AGY_LEGACY_UNIFIED_SESSION_FILENAME,
  AGY_UNIFIED_SESSION_FILENAME,
  antigravityTokenFile,
  antigravityUnifiedTokenFile,
  antigravityUsageProbeHome,
} from '../antigravity-token'
import type { ProgramOptions, ProgramRun } from '../adapter-install'
import type { LaunchSpec } from '../catalog'
import type { AgentConnection, AgentInit } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import { HostError } from '../errors'
import type { Env } from '../find-command'
import { EnvironmentService } from '../shell-env'
import { TextRing } from '../ring'
import { tempFolder } from '../testing/temp'

const FILE_TOKEN = 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'

interface Launch {
  spec: LaunchSpec
  env: Env
}

/** A manager whose only harness is Antigravity, run from `program`, with one added agent. */
async function manager(
  program: string,
  folder: string,
  options: {
    sessionRouterPath?: string | null
    version?: string
    baseEnv?: Env
    envKeyIsSet?: (agentId: string, variable: string) => boolean
    runProgram?: (options: ProgramOptions) => Promise<ProgramRun>
  } = {},
) {
  const root = await tempFolder('kettu-agy-agents-')
  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  const settings: HostSettings = {
    locale: 'en',
    initialSetupDone: true,
    agents: { antigravity: { enabled: true, binaryPath: program } },
    addedAgents: [{ id: 'antigravity~work', name: 'Work', configDir: folder, created: true }],
    disabledAgents: [],
    proxy: DEFAULT_SETTINGS.proxy,
    git: DEFAULT_SETTINGS.git,
    mcp: DEFAULT_SETTINGS.mcp,
    marketplace: DEFAULT_SETTINGS.marketplace,
    startModes: DEFAULT_SETTINGS.startModes,
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
  const launches: Launch[] = []
  const noting: ProcessDriver = {
    kind: 'process',
    connect: () => ({}) as unknown as AgentConnection,
  }
  const agents = new AgentManager({
    catalog: [ANTIGRAVITY],
    platform,
    nodeRuntime,
    appVersion: '0.0.0-test',
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '', HOME: '/Users/me', ...options.baseEnv },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    }),
    diagnostics: new Diagnostics(),
    launcher: {
      launch: (_def, spec, env) => {
        launches.push({ spec, env })
        throw new Error('the test starts nothing')
      },
    },
    settings: () => settings,
    ...(options.envKeyIsSet ? { envKeyIsSet: options.envKeyIsSet } : {}),
    ...(options.runProgram ? { runProgram: options.runProgram } : {}),
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    ...(options.sessionRouterPath !== undefined
      ? { sessionRouterPath: options.sessionRouterPath }
      : {}),
    // Antigravity starts through the driver that gives a model API a process of its own.
    drivers: { 'acp-providers': noting },
    probeCli: async () => ({ version: options.version ?? '1.5.17' }),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  return { agents, launches }
}

describe('an added Google Antigravity agent', () => {
  it('runs agy with its own folder and file token, the default agent with neither', async () => {
    const dir = await tempFolder('kettu-agy-program-')
    const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const folder = path.join(dir, 'agents', 'antigravity~work')
    const { agents, launches } = await manager(program, folder)

    await expect(agents.ensureReady('antigravity~work')).rejects.toThrow()
    await expect(agents.ensureReady('antigravity')).rejects.toThrow()

    expect(launches).toHaveLength(2)
    const [added, own] = launches
    expect(added?.spec.args.slice(-2)).toEqual(['--gemini-dir', path.join(folder, '.gemini')])
    expect(added?.env[FILE_TOKEN]).toBe('1')
    // Its sessions run the user's commands, which keep the user's own home folder.
    expect(added?.env.HOME).toBe('/Users/me')

    expect(own?.spec.args).not.toContain('--gemini-dir')
    expect(own?.env[FILE_TOKEN]).toBeUndefined()
  })

  it('passes --session-arg=--app-data-dir to the session router alongside --gemini-dir for added accounts', async () => {
    const dir = await tempFolder('kettu-agy-routed-')
    const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const folder = path.join(dir, 'agents', 'antigravity~work')
    const { agents, launches } = await manager(program, folder, {
      sessionRouterPath: '/kettu/router.js',
    })

    await expect(agents.ensureReady('antigravity~work')).rejects.toThrow()
    await expect(agents.ensureReady('antigravity')).rejects.toThrow()

    expect(launches).toHaveLength(2)
    const [added, own] = launches
    expect(added?.spec.args).toEqual([
      '/kettu/router.js',
      '--folder-per-session',
      '--session-flag=--dangerously-skip-permissions',
      '--session-arg=--app-data-dir',
      program,
      'acp',
      '--gemini-dir',
      path.join(folder, '.gemini'),
    ])
    expect(own?.spec.args).toEqual([
      '/kettu/router.js',
      '--folder-per-session',
      '--session-flag=--dangerously-skip-permissions',
      '--session-arg=--app-data-dir',
      program,
      'acp',
    ])
  })

  it('blocks isolated launch on agy older than 1.5.16 and exposes unsupported isolation status', async () => {
    const dir = await tempFolder('kettu-agy-old-')
    const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const folder = path.join(dir, 'agents', 'antigravity~work')
    const { agents, launches } = await manager(program, folder, { version: '1.5.15' })

    await expect(agents.ensureReady('antigravity~work')).rejects.toThrow(/1\.5\.16/)
    expect(launches).toHaveLength(0)

    const status = agents.status('antigravity~work')
    expect(status.isolation?.supported).toBe(false)
    expect(status.isolation?.mode).toBe('file')
    expect(status.isolation?.minVersion).toBe('1.5.16')
  })

  it('sanitizes conflicting ambient env vars for isolated accounts and strips FILE_TOKEN on default', async () => {
    const dir = await tempFolder('kettu-agy-env-')
    const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const folder = path.join(dir, 'agents', 'antigravity~work')
    const { agents, launches } = await manager(program, folder, {
      baseEnv: {
        [FILE_TOKEN]: '1',
        GEMINI_API_KEY: 'ambient-leak',
        AGY_LLM_GATEWAY_URL: 'https://leak.example',
      },
    })

    await expect(agents.ensureReady('antigravity~work')).rejects.toThrow()
    await expect(agents.ensureReady('antigravity')).rejects.toThrow()

    const [added, own] = launches
    expect(added?.env[FILE_TOKEN]).toBe('1')
    expect(added?.env.GEMINI_API_KEY).toBeUndefined()
    expect(added?.env.AGY_LLM_GATEWAY_URL).toBeUndefined()
    expect(own?.env[FILE_TOKEN]).toBeUndefined()
  })

  it('reads isolated token email, reports file isolation status, and signs out by removing local files', async () => {
    const dir = await tempFolder('kettu-agy-signout-')
    const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const folder = path.join(dir, 'agents', 'antigravity~work')
    const tokenFile = antigravityTokenFile(folder)
    await mkdir(path.dirname(tokenFile), { recursive: true })
    await writeFile(
      tokenFile,
      JSON.stringify({
        token: {
          access_token: 'ya29.work',
          refresh_token: '1//work',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'work@example.com',
      }),
    )

    const { agents, launches } = await manager(program, folder, { version: '1.5.20' })
    await agents.detectAll()

    const before = agents.status('antigravity~work')
    expect(before.signIn).toBe('signed-in')
    expect(before.account?.email).toBe('work@example.com')
    expect(before.canLogout).toBe(true)
    expect(before.isolation?.mode).toBe('file')
    expect(before.isolation?.tokenPresent).toBe(true)
    expect(before.isolation?.loginCommands.powershell).toContain(
      "$env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1'",
    )
    expect(before.isolation?.loginCommands.cmd).toContain(
      'set "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1"',
    )
    expect(before.isolation?.terminalCommand).toContain(FILE_TOKEN)

    // Local file logout succeeds without launching agy.
    await agents.logout('antigravity~work')
    expect(launches).toHaveLength(0)
    await expect(readFile(tokenFile, 'utf8')).rejects.toThrow()

    const after = agents.status('antigravity~work')
    expect(after.signIn).toBe('required')
    expect(after.account).toBeNull()
    expect(after.isolation?.tokenPresent).toBe(false)
  })

  it('recognizes isolated ownHome signed in with antigravity-oauth-token-unified only, reads Enterprise usage via probe home, and cleans up on logout (#6795)', async () => {
    const dir = await tempFolder('kettu-agy-unified-enterprise-')
    const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const folder = path.join(dir, 'agents', 'antigravity~work')
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const unifiedTokenFile = antigravityUnifiedTokenFile(folder, platform)
    const unifiedSessionFile = path.join(
      folder,
      '.gemini',
      'antigravity-cli',
      AGY_UNIFIED_SESSION_FILENAME,
    )
    const legacyUnifiedSessionFile = path.join(
      folder,
      '.gemini',
      AGY_LEGACY_UNIFIED_SESSION_FILENAME,
    )
    const settingsFile = path.join(folder, '.gemini', 'antigravity-cli', 'settings.json')
    const onboardingFile = path.join(
      folder,
      '.gemini',
      'antigravity-cli',
      'cache',
      'onboarding.json',
    )
    const unifiedTokenJson = JSON.stringify({
      token: {
        access_token: 'ya29.ge-access',
        refresh_token: '1//ge-refresh',
        token_type: 'Bearer',
        expiry: '2099-01-01T00:00:00Z',
      },
      auth_method: 'gcp',
      unified: true,
      id_token_email: 'user@org.edu',
      project_id: 'my-ge-project',
      region: 'us',
      user_tier: 'gcp-ge-standard-tier',
      tier_display_name: 'Gemini Enterprise Standard',
      license_type: 1,
    })
    const settingsJson = JSON.stringify({ gcp: { project: 'my-ge-project', location: 'us' } })
    const onboardingJson = JSON.stringify({ enterpriseOnboardingComplete: true })

    await mkdir(path.dirname(onboardingFile), { recursive: true })
    await writeFile(unifiedTokenFile, unifiedTokenJson, 'utf8')
    await writeFile(unifiedSessionFile, 'unified-session', 'utf8')
    await writeFile(legacyUnifiedSessionFile, 'legacy-unified-session', 'utf8')
    await writeFile(settingsFile, settingsJson, 'utf8')
    await writeFile(onboardingFile, onboardingJson, 'utf8')

    const usageJson = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  window: '5h',
                  remaining_fraction: 0.9,
                  reset_time: '2099-01-01T05:00:00Z',
                },
              ],
            },
          ],
        },
      },
    })
    const probeHome = antigravityUsageProbeHome(folder, platform)
    const runProgram = vi.fn(async (opts: ProgramOptions): Promise<ProgramRun> => {
      const homeKey = platform === 'win32' ? 'USERPROFILE' : 'HOME'
      expect(opts.env[homeKey]).toBe(probeHome)
      expect(opts.env[FILE_TOKEN]).toBe('1')
      expect(await readFile(antigravityUnifiedTokenFile(probeHome, platform), 'utf8')).toBe(
        unifiedTokenJson,
      )
      expect(
        await readFile(path.join(probeHome, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'),
      ).toBe(settingsJson)
      expect(
        await readFile(
          path.join(probeHome, '.gemini', 'antigravity-cli', 'cache', 'onboarding.json'),
          'utf8',
        ),
      ).toBe(onboardingJson)
      const output = new TextRing(4096)
      output.push(usageJson)
      return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout: usageJson }
    })

    const { agents, launches } = await manager(program, folder, {
      version: '1.5.32',
      runProgram,
    })
    await agents.detectAll()

    const before = agents.status('antigravity~work')
    expect(before.signIn).toBe('signed-in')
    expect(before.account).toEqual({
      kind: 'account',
      label: 'Gemini Enterprise Standard',
      email: 'user@org.edu',
    })
    expect(before.canLogout).toBe(true)
    expect(before.isolation?.mode).toBe('file')
    expect(before.isolation?.tokenPresent).toBe(true)

    await agents.refreshLimits('antigravity~work', { force: true, probePlan: false })
    expect(runProgram).toHaveBeenCalledTimes(1)
    expect(agents.status('antigravity~work').limits[0]?.usedPercent).toBe(10)

    await agents.logout('antigravity~work')
    expect(launches).toHaveLength(0)
    await expect(readFile(unifiedTokenFile, 'utf8')).rejects.toThrow()
    await expect(readFile(unifiedSessionFile, 'utf8')).rejects.toThrow()
    await expect(readFile(legacyUnifiedSessionFile, 'utf8')).rejects.toThrow()

    const after = agents.status('antigravity~work')
    expect(after.signIn).toBe('required')
    expect(after.account).toBeNull()
    expect(after.isolation?.tokenPresent).toBe(false)
    await agents.stopAll()
  })

  it('未初始化前按已探测 agy CLI 版本预置 forkSession 与历史消息点降级标记，旧版本自动降级关闭', async () => {
    const dir = await tempFolder('kettu-agy-fork-cap-')
    const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const folder = path.join(dir, 'agents', 'antigravity~work')

    // agy 1.5.22：不支持原生 session/fork，未启动前即关闭分叉入口，且不开启 Rewind。
    const oldRun = await manager(program, folder, { version: '1.5.22' })
    await oldRun.agents.detectAll()
    const oldStatus = oldRun.agents.status('antigravity')
    expect(oldStatus.capabilities.forkSession).toBe(false)
    expect(oldStatus.capabilities.forkAtMessage).toBe(false)
    expect(oldStatus.capabilities.forkAtMessageFallback).toBeUndefined()
    expect(oldStatus.capabilities.rewind).toBeUndefined()

    // agy 1.5.23-1.5.27：未启动前即可感知原生分叉能力及历史消息点延续降级，Rewind 保持未支持。
    const newRun = await manager(program, folder, { version: '1.5.26' })
    await newRun.agents.detectAll()
    for (const id of ['antigravity', 'antigravity~work'] as const) {
      const status = newRun.agents.status(id)
      expect(status.capabilities.forkSession).toBe(true)
      expect(status.capabilities.forkAtMessage).toBe(false)
      expect(status.capabilities.forkAtMessageFallback).toBe(true)
      expect(status.capabilities.rewind).toBeUndefined()
    }

    // agy 1.5.28+: pre-init status enables native turn-level forkAtMessage and rewind while
    // retaining fallback for legacy cached replies without messageIds.
    const v28Run = await manager(program, folder, { version: '1.5.28' })
    await v28Run.agents.detectAll()
    for (const id of ['antigravity', 'antigravity~work'] as const) {
      const status = v28Run.agents.status(id)
      expect(status.capabilities.forkSession).toBe(true)
      expect(status.capabilities.forkAtMessage).toBe(true)
      expect(status.capabilities.forkAtMessageFallback).toBe(true)
      expect(status.capabilities.rewind).toBe(true)
    }
  })

  it('surfaces limitsErrorAction when Google account verification is required and clears it on success', async () => {
    const dir = await tempFolder('kettu-agy-verify-status-')
    const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const folder = path.join(dir, 'agents', 'antigravity~work')
    const tokenFile = antigravityTokenFile(folder)
    await mkdir(path.dirname(tokenFile), { recursive: true })
    await writeFile(
      tokenFile,
      JSON.stringify({
        token: {
          access_token: 'ya29.test',
          refresh_token: '1//test',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'verify@example.com',
      }),
      'utf8',
    )

    const verifyUrl =
      'https://accounts.google.com/v3/signin/continue?plt=test&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini'
    const learnMoreUrl = 'https://support.google.com/accounts?p=al_alert'
    let failVerification = true
    const { agents } = await manager(program, folder, {
      version: '1.5.28',
      runProgram: async () => {
        if (failVerification) {
          const probeLogDir = path.join(
            antigravityUsageProbeHome(folder),
            '.gemini',
            'antigravity-cli',
            'log',
          )
          await mkdir(probeLogDir, { recursive: true })
          await writeFile(
            path.join(probeLogDir, 'cli-20261211_015500.log'),
            JSON.stringify({
              error: {
                code: 403,
                status: 'PERMISSION_DENIED',
                details: [
                  {
                    reason: 'VALIDATION_REQUIRED',
                    metadata: {
                      validation_url: verifyUrl,
                      validation_learn_more_url: learnMoreUrl,
                    },
                  },
                ],
              },
            }),
            'utf8',
          )
          const stderr =
            'Error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\n'
          const output = new TextRing(16 * 1024)
          output.push(stderr)
          return {
            stdout: '',
            output,
            code: 1,
            signal: null,
            timedOut: false,
            aborted: false,
          }
        }
        const stdout = JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Gemini',
                  description: 'Models within this group: Gemini 4 Hydrogen',
                  buckets: [
                    {
                      window: '5h',
                      remaining_fraction: 0.75,
                      reset_time: '2099-01-01T05:00:00Z',
                    },
                  ],
                },
              ],
            },
          },
        })
        const output = new TextRing(16 * 1024)
        output.push(stdout)
        return {
          stdout,
          output,
          code: 0,
          signal: null,
          timedOut: false,
          aborted: false,
        }
      },
    })

    await expect(
      agents.refreshLimits('antigravity~work', { force: true, probePlan: false }),
    ).rejects.toThrow(/Verify your account to continue/)

    const failedStatus = agents.status('antigravity~work')
    expect(failedStatus.signIn).not.toBe('required')
    expect(failedStatus.limitsError).toContain('Verify your account to continue.')
    expect(failedStatus.limitsErrorAction).toEqual({
      kind: 'verify-account',
      url: verifyUrl,
      learnMoreUrl,
    })

    failVerification = false
    await agents.refreshLimits('antigravity~work', { force: true, probePlan: false })

    const okStatus = agents.status('antigravity~work')
    expect(okStatus.limitsError).toBeUndefined()
    expect(okStatus.limitsErrorAction).toBeUndefined()
    expect(okStatus.limits).toHaveLength(1)
  })

  it('does not defer isolated antigravity~* limit reads even when busySessions >= 3 (#6277)', async () => {
    const dir = await tempFolder('kettu-agy-isolated-busy-')
    const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const folder = path.join(dir, 'agents', 'antigravity~work')
    const tokenFile = antigravityTokenFile(folder)
    await mkdir(path.dirname(tokenFile), { recursive: true })
    await writeFile(
      tokenFile,
      JSON.stringify({
        token: {
          access_token: 'ya29.work',
          refresh_token: '1//work',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'work@example.com',
      }),
      'utf8',
    )

    const usageJson = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  window: '5h',
                  remaining_fraction: 0.8,
                  reset_time: '2099-01-01T05:00:00Z',
                },
              ],
            },
          ],
        },
      },
    })
    const seenEnvs: Env[] = []
    const runProgram = vi.fn(async (opts: ProgramOptions): Promise<ProgramRun> => {
      seenEnvs.push({ ...opts.env })
      const output = new TextRing(4096)
      output.push(usageJson)
      return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout: usageJson }
    })

    const { agents } = await manager(program, folder, { version: '1.5.28', runProgram })
    agents.hooks = {
      liveSessions: () => 5,
      busySessions: () => 5,
      activeTurnSessions: () => 5,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }
    await agents.detectAll()

    // Non-forced refresh must run immediately in the isolated probe home despite 5 busy sessions.
    await agents.refreshLimits('antigravity~work')
    expect(runProgram).toHaveBeenCalledTimes(1)
    expect(seenEnvs[0]?.[FILE_TOKEN]).toBe('1')
    const expectedProbeHome = antigravityUsageProbeHome(
      folder,
      process.platform === 'win32' ? 'win32' : process.platform,
    )
    expect(seenEnvs[0]?.[process.platform === 'win32' ? 'USERPROFILE' : 'HOME']).toBe(
      expectedProbeHome,
    )
    expect(agents.status('antigravity~work').limits[0]?.usedPercent).toBe(20)
    await agents.stopAll()
  })

  it('runs file-backed default antigravity account in isolated probe home while busy and falls back safely if token disappears (#6277)', async () => {
    const dir = await tempFolder('kettu-agy-default-file-probe-')
    const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const defaultHome = path.join(dir, 'default-home')
    const folder = path.join(dir, 'agents', 'antigravity~work')
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const tokenPath = antigravityTokenFile(defaultHome, platform)
    const authStatePath = path.join(
      defaultHome,
      '.gemini',
      'antigravity-cli',
      'cache',
      'acp-auth-state.json',
    )
    const logDir = path.join(defaultHome, '.gemini', 'antigravity-cli', 'log')
    await mkdir(path.dirname(authStatePath), { recursive: true })
    await mkdir(logDir, { recursive: true })
    await writeFile(authStatePath, JSON.stringify({ methodId: 'oauth-personal' }), 'utf8')
    await writeFile(
      path.join(logDir, 'cli-20261201_080000.log'),
      'I1201 08:00:00.100000 1 composite_token_storage.go:42] Using file-based token storage\n',
      'utf8',
    )
    await writeFile(
      tokenPath,
      JSON.stringify({
        token: {
          access_token: 'ya29.default-file',
          refresh_token: '1//default-file',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
      }),
      'utf8',
    )

    const usageJson = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  window: '5h',
                  remaining_fraction: 0.65,
                  reset_time: '2099-01-01T05:00:00Z',
                },
              ],
            },
          ],
        },
      },
    })
    const probeHome = antigravityUsageProbeHome(defaultHome, platform)
    const probeLogDir = path.join(probeHome, '.gemini', 'antigravity-cli', 'log')
    const seenEnvs: Env[] = []
    const runProgram = vi.fn(async (opts: ProgramOptions): Promise<ProgramRun> => {
      seenEnvs.push({ ...opts.env })
      await mkdir(probeLogDir, { recursive: true })
      await writeFile(
        path.join(probeLogDir, 'cli-20261201_090000.log'),
        [
          'I1201 09:00:00.100000 1 composite_token_storage.go:42] Using file-based token storage',
          'I1201 09:00:00.200000 1 server_oauth.go:221] applyAuthResult: email=default-file@example.com',
        ].join('\n'),
        'utf8',
      )
      const output = new TextRing(4096)
      output.push(usageJson)
      return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout: usageJson }
    })

    let activeTurns = 4
    const homeEnvKey = platform === 'win32' ? 'USERPROFILE' : 'HOME'
    const { agents } = await manager(program, folder, {
      version: '1.5.28',
      baseEnv: { [homeEnvKey]: defaultHome },
      runProgram,
    })
    agents.hooks = {
      liveSessions: () => activeTurns,
      busySessions: () => activeTurns,
      activeTurnSessions: () => activeTurns,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }
    await agents.detectAll()

    // File-backed default account refreshes while busy via probeHome with FILE_TOKEN forced on,
    // and picks up observed email from the probe CLI log.
    await agents.refreshLimits('antigravity')
    expect(runProgram).toHaveBeenCalledTimes(1)
    expect(seenEnvs[0]?.[homeEnvKey]).toBe(probeHome)
    expect(seenEnvs[0]?.[FILE_TOKEN]).toBe('1')
    expect(agents.status('antigravity').limits[0]?.usedPercent).toBe(35)
    expect(agents.status('antigravity').account?.email).toBe('default-file@example.com')

    // If the local token file disappears before the next refresh, fall back safely to shared-home
    // busy protection (defers while active turns run, then runs against defaultHome once idle).
    await rm(tokenPath, { force: true })
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000)
    try {
      await agents.refreshLimits('antigravity')
      expect(runProgram).toHaveBeenCalledTimes(1)

      activeTurns = 0
      agents.sessionActivityChanged('antigravity')
      await vi.waitFor(() => expect(runProgram).toHaveBeenCalledTimes(2))
      expect(seenEnvs[1]?.[homeEnvKey]).toBe(defaultHome)
      expect(seenEnvs[1]?.[FILE_TOKEN]).toBeUndefined()
    } finally {
      nowSpy.mockRestore()
    }
    await agents.stopAll()
  })

  it('keeps file-backed default account on shared-home deferral on agy < 1.5.16 without throwing agyIsolationTooOld (#6277)', async () => {
    const dir = await tempFolder('kettu-agy-default-old-file-')
    const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const defaultHome = path.join(dir, 'default-home')
    const folder = path.join(dir, 'agents', 'antigravity~work')
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const tokenPath = antigravityTokenFile(defaultHome, platform)
    const authStatePath = path.join(
      defaultHome,
      '.gemini',
      'antigravity-cli',
      'cache',
      'acp-auth-state.json',
    )
    const logDir = path.join(defaultHome, '.gemini', 'antigravity-cli', 'log')
    await mkdir(path.dirname(authStatePath), { recursive: true })
    await mkdir(logDir, { recursive: true })
    await writeFile(authStatePath, JSON.stringify({ methodId: 'oauth-personal' }), 'utf8')
    await writeFile(
      path.join(logDir, 'cli-20261201_080000.log'),
      'I1201 08:00:00.100000 1 composite_token_storage.go:42] Using file-based token storage\n',
      'utf8',
    )
    await writeFile(
      tokenPath,
      JSON.stringify({
        token: {
          access_token: 'ya29.old-default',
          refresh_token: '1//old-default',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'old-default@example.com',
      }),
      'utf8',
    )

    const runProgram = vi.fn<(_: ProgramOptions) => Promise<ProgramRun>>()
    const homeEnvKey = platform === 'win32' ? 'USERPROFILE' : 'HOME'
    const { agents } = await manager(program, folder, {
      version: '1.5.15',
      baseEnv: { [homeEnvKey]: defaultHome },
      runProgram,
    })
    agents.hooks = {
      liveSessions: () => 1,
      busySessions: () => 1,
      activeTurnSessions: () => 1,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }
    await agents.detectAll()

    // On agy 1.5.15 (< 1.5.16), file-backed default account must NOT throw agyIsolationTooOld
    // and must still defer while an active turn is running.
    await expect(agents.refreshLimits('antigravity')).resolves.toBeUndefined()
    expect(runProgram).not.toHaveBeenCalled()
    await agents.stopAll()
  })

  it('stops an idle isolated Antigravity runtime before removing local token files (#7319)', async () => {
    const dir = await tempFolder('kettu-agy-logout-order-')
    const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const folder = path.join(dir, 'agents', 'antigravity~work')
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const tokenFile = antigravityTokenFile(folder, platform)
    await mkdir(path.dirname(tokenFile), { recursive: true })
    await writeFile(
      tokenFile,
      JSON.stringify({
        token: {
          access_token: 'ya29.work',
          refresh_token: '1//work',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'work@example.com',
      }),
      'utf8',
    )

    const root = await tempFolder('kettu-agy-logout-order-host-')
    const nodeRuntime = { command: process.execPath, env: {} }
    const events: string[] = []
    let tokenExistedDuringStop = false
    const init: AgentInit = {
      protocolVersion: 1,
      name: 'antigravity',
      version: '1.5.32',
      capabilities: {
        loadSession: true,
        listSessions: true,
        resumeSession: true,
        closeSession: true,
        deleteSession: false,
        forkSession: true,
        forkAtMessage: true,
        ownTitles: null,
        logout: true,
        steering: true,
        mcpHttp: true,
        mcpSse: false,
        mcpStdio: true,
        prompt: { image: true, audio: false, embeddedContext: true },
      },
      authMethods: [
        { id: 'oauth-personal', name: 'Sign in with Google', type: 'agent', args: [], env: {} },
      ],
      raw: {},
    }
    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: { antigravity: { enabled: true, binaryPath: program } },
      addedAgents: [{ id: 'antigravity~work', name: 'Work', configDir: folder, created: true }],
      disabledAgents: [],
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: DEFAULT_SETTINGS.startModes,
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      workflow: DEFAULT_SETTINGS.workflow,
      startedSessions: DEFAULT_SETTINGS.startedSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }

    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: '', HOME: root },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          let exit!: () => void
          const exited = new Promise<{ code: number; signal: null }>((resolve) => {
            exit = () => resolve({ code: 0, signal: null })
          })
          const run = {
            pid: null,
            startedAt: 0,
            exited,
            hasExited: false,
            stop: async () => {
              events.push('stop')
              tokenExistedDuringStop = await stat(tokenFile)
                .then(() => true)
                .catch(() => false)
              run.hasExited = true
              exit()
              return { code: 0, signal: null }
            },
            kill: async () => {
              run.hasExited = true
              exit()
            },
            transport: {} as never,
          }
          return run
        },
      },
      settings: () => settings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      drivers: {
        'acp-providers': {
          kind: 'process',
          connect: () =>
            ({
              initialize: async () => init,
              logout: async () => {
                events.push('connection.logout')
              },
              close: () => {},
            }) as unknown as AgentConnection,
        },
      },
      probeCli: async () => ({ version: '1.5.32' }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    await agents.detectAll()
    await agents.ensureReady('antigravity~work')
    expect(agents.status('antigravity~work').signIn).toBe('signed-in')

    await agents.logout('antigravity~work')

    expect(events).toEqual(['connection.logout', 'stop'])
    expect(tokenExistedDuringStop).toBe(true)
    await expect(readFile(tokenFile, 'utf8')).rejects.toThrow()
    const after = agents.status('antigravity~work')
    expect(after.signIn).toBe('required')
    expect(after.account).toBeNull()
    expect(after.isolation?.tokenPresent).toBe(false)
    await agents.stopAll()
  })

  it('surfaces local token deletion errors without marking isolated Antigravity signed out, and succeeds on retry (#7319)', async () => {
    const dir = await tempFolder('kettu-agy-logout-fail-')
    const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const folder = path.join(dir, 'agents', 'antigravity~work')
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const tokenFile = antigravityTokenFile(folder, platform)
    await mkdir(path.dirname(tokenFile), { recursive: true })
    await writeFile(
      tokenFile,
      JSON.stringify({
        token: {
          access_token: 'ya29.work',
          refresh_token: '1//work',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'work@example.com',
      }),
      'utf8',
    )

    const { agents } = await manager(program, folder, { version: '1.5.32' })
    const accountChanged = vi.fn(async () => {})
    agents.hooks = {
      liveSessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged,
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }
    await agents.detectAll()
    expect(agents.status('antigravity~work')).toMatchObject({
      signIn: 'signed-in',
      canLogout: true,
      account: { email: 'work@example.com' },
      isolation: { tokenPresent: true },
    })

    // Use real directory-permission EACCES on non-root POSIX so the token file itself remains
    // readable and undeletable on disk; fall back to a blocking directory at the unified token
    // path on Windows/root so the failure is still enforced by the real filesystem.
    const usePosixReadOnlyDir = process.platform !== 'win32' && process.getuid?.() !== 0
    const cliDir = path.dirname(tokenFile)
    const blockingUnifiedDir = antigravityUnifiedTokenFile(folder, platform)
    if (usePosixReadOnlyDir) {
      await chmod(cliDir, 0o500)
    } else {
      await mkdir(blockingUnifiedDir, { recursive: true })
    }

    try {
      let caught: unknown
      try {
        await agents.logout('antigravity~work')
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(HostError)
      const hostErr = caught as HostError
      expect(hostErr.code).toBe('agent_error')
      const expectedPath = usePosixReadOnlyDir ? tokenFile : blockingUnifiedDir
      expect(hostErr.message).toContain(expectedPath)
      expect(hostErr.data).toMatchObject({
        failedPaths: expect.arrayContaining([expectedPath]),
        remoteLogoutSucceeded: false,
      })

      // Slot must NOT be marked signed out while local sign-in removal failed.
      const stillSignedIn = agents.status('antigravity~work')
      expect(stillSignedIn.signIn).toBe('signed-in')
      expect(stillSignedIn.account?.email).toBe('work@example.com')
      expect(stillSignedIn.isolation?.tokenPresent).toBe(true)
      expect(stillSignedIn.canLogout).toBe(true)
      expect(accountChanged).not.toHaveBeenCalled()
      if (usePosixReadOnlyDir) {
        expect((await stat(tokenFile)).isFile()).toBe(true)
      }
    } finally {
      if (usePosixReadOnlyDir) {
        await chmod(cliDir, 0o700)
      } else {
        await rm(blockingUnifiedDir, { recursive: true, force: true })
      }
    }

    // Once the filesystem error is resolved, retrying logout removes the token and signs out.
    await agents.logout('antigravity~work')
    await expect(readFile(tokenFile, 'utf8')).rejects.toThrow()
    const afterRetry = agents.status('antigravity~work')
    expect(afterRetry.signIn).toBe('required')
    expect(afterRetry.account).toBeNull()
    expect(afterRetry.isolation?.tokenPresent).toBe(false)
    expect(accountChanged).toHaveBeenCalledWith('antigravity~work')
    await agents.stopAll()
  })

  it('reports partial sign-out when remote logout succeeds or fails against local cleanup (#7319)', async () => {
    const makeRuntimeManager = async (options: {
      remoteLogout: (hooks: { authState?: (state: 'unauthenticated') => void }) => Promise<void>
    }) => {
      const dir = await tempFolder('kettu-agy-logout-partial-')
      const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
      await writeFile(program, '')
      await chmod(program, 0o755)
      const folder = path.join(dir, 'agents', 'antigravity~work')
      const platform: Platform =
        process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
      const tokenFile = antigravityTokenFile(folder, platform)
      await mkdir(path.dirname(tokenFile), { recursive: true })
      await writeFile(
        tokenFile,
        JSON.stringify({
          token: {
            access_token: 'ya29.work',
            refresh_token: '1//work',
            expiry: '2099-01-01T00:00:00Z',
          },
          auth_method: 'oauth-personal',
          id_token_email: 'work@example.com',
        }),
        'utf8',
      )

      const root = await tempFolder('kettu-agy-logout-partial-host-')
      const nodeRuntime = { command: process.execPath, env: {} }
      const init: AgentInit = {
        protocolVersion: 1,
        name: 'antigravity',
        version: '1.5.32',
        capabilities: {
          loadSession: true,
          listSessions: true,
          resumeSession: true,
          closeSession: true,
          deleteSession: false,
          forkSession: true,
          forkAtMessage: true,
          ownTitles: null,
          logout: true,
          steering: true,
          mcpHttp: true,
          mcpSse: false,
          mcpStdio: true,
          prompt: { image: true, audio: false, embeddedContext: true },
        },
        authMethods: [
          { id: 'oauth-personal', name: 'Sign in with Google', type: 'agent', args: [], env: {} },
        ],
        raw: {},
      }
      const settings: HostSettings = {
        locale: 'en',
        initialSetupDone: true,
        agents: { antigravity: { enabled: true, binaryPath: program } },
        addedAgents: [{ id: 'antigravity~work', name: 'Work', configDir: folder, created: true }],
        disabledAgents: [],
        proxy: DEFAULT_SETTINGS.proxy,
        git: DEFAULT_SETTINGS.git,
        mcp: DEFAULT_SETTINGS.mcp,
        marketplace: DEFAULT_SETTINGS.marketplace,
        startModes: DEFAULT_SETTINGS.startModes,
        idleSessions: DEFAULT_SETTINGS.idleSessions,
        workflow: DEFAULT_SETTINGS.workflow,
        startedSessions: DEFAULT_SETTINGS.startedSessions,
        usage: { fromComputer: false },
        sessionTitles: true,
        promptSuggestions: true,
        continueAfterLimit: true,
        agentPasswords: false,
        lightModel: { mode: 'small' },
        defaultAgent: null,
        computerUse: DEFAULT_SETTINGS.computerUse,
        downloadService: false,
      }
      const agents = new AgentManager({
        catalog: [ANTIGRAVITY],
        platform,
        nodeRuntime,
        appVersion: '0.0.0-test',
        env: new EnvironmentService({
          platform,
          nodeRuntime,
          baseEnv: { PATH: '', HOME: root },
          resolve: async ({ baseEnv }) => ({
            env: baseEnv,
            source: 'inherited',
            shell: null,
            durationMs: 0,
            warning: null,
          }),
          probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
        }),
        diagnostics: new Diagnostics(),
        launcher: {
          launch: () => {
            let exit!: () => void
            const exited = new Promise<{ code: number; signal: null }>((resolve) => {
              exit = () => resolve({ code: 0, signal: null })
            })
            const run = {
              pid: null,
              startedAt: 0,
              exited,
              hasExited: false,
              stop: async () => {
                run.hasExited = true
                exit()
                return { code: 0, signal: null }
              },
              kill: async () => {
                run.hasExited = true
                exit()
              },
              transport: {} as never,
            }
            return run
          },
        },
        settings: () => settings,
        reportsDir: path.join(root, 'reports'),
        adaptersDir: root,
        drivers: {
          'acp-providers': {
            kind: 'process',
            connect: (_transport, context) =>
              ({
                initialize: async () => init,
                logout: () => options.remoteLogout(context.hooks),
                close: () => {},
              }) as unknown as AgentConnection,
          },
        },
        probeCli: async () => ({ version: '1.5.32' }),
        status: () => {},
        processes: () => {},
        authCommands: () => {},
      })
      await agents.detectAll()
      await agents.ensureReady('antigravity~work')
      return { agents, folder, platform, tokenFile }
    }

    // 1. Remote logout succeeds (even emitting authState('unauthenticated')), but local cleanup fails.
    {
      const { agents, folder, platform, tokenFile } = await makeRuntimeManager({
        remoteLogout: async (hooks) => {
          hooks.authState?.('unauthenticated')
        },
      })
      const blockingDir = antigravityUnifiedTokenFile(folder, platform)
      const usePosixReadOnlyDir = process.platform !== 'win32' && process.getuid?.() !== 0
      const cliDir = path.dirname(tokenFile)
      if (usePosixReadOnlyDir) await chmod(cliDir, 0o500)
      else await mkdir(blockingDir, { recursive: true })
      try {
        let caught: unknown
        try {
          await agents.logout('antigravity~work')
        } catch (error) {
          caught = error
        }
        expect(caught).toBeInstanceOf(HostError)
        const hostErr = caught as HostError
        expect(hostErr.message).toContain('signed out remotely')
        expect(hostErr.data).toMatchObject({ remoteLogoutSucceeded: true })
        const status = agents.status('antigravity~work')
        expect(status.signIn).toBe('signed-in')
        expect(status.account?.email).toBe('work@example.com')
        expect(status.isolation?.tokenPresent).toBe(true)
      } finally {
        if (usePosixReadOnlyDir) await chmod(cliDir, 0o700)
        else await rm(blockingDir, { recursive: true, force: true })
        await agents.stopAll()
      }
    }

    // 2. Remote logout rejects, while local cleanup succeeds -> disk state is signed-out AND error surfaces.
    {
      const { agents, tokenFile } = await makeRuntimeManager({
        remoteLogout: async () => {
          throw new Error('remote revoke timeout')
        },
      })
      let caught: unknown
      try {
        await agents.logout('antigravity~work')
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(HostError)
      const hostErr = caught as HostError
      expect(hostErr.message).toContain('remote revoke timeout')
      expect(hostErr.data).toMatchObject({ localRemoved: true, remoteLogoutSucceeded: false })
      await expect(readFile(tokenFile, 'utf8')).rejects.toThrow()
      const status = agents.status('antigravity~work')
      expect(status.signIn).toBe('required')
      expect(status.account).toBeNull()
      expect(status.isolation?.tokenPresent).toBe(false)
      await agents.stopAll()
    }

    // 3. Both remote logout and local cleanup fail -> error surfaces both and slot stays signed in.
    {
      const { agents, folder, platform, tokenFile } = await makeRuntimeManager({
        remoteLogout: async () => {
          throw new Error('remote logout refused')
        },
      })
      const blockingDir = antigravityUnifiedTokenFile(folder, platform)
      const usePosixReadOnlyDir = process.platform !== 'win32' && process.getuid?.() !== 0
      const cliDir = path.dirname(tokenFile)
      if (usePosixReadOnlyDir) await chmod(cliDir, 0o500)
      else await mkdir(blockingDir, { recursive: true })
      try {
        let caught: unknown
        try {
          await agents.logout('antigravity~work')
        } catch (error) {
          caught = error
        }
        expect(caught).toBeInstanceOf(HostError)
        const hostErr = caught as HostError
        expect(hostErr.message).toContain('remote logout refused')
        expect(hostErr.data).toMatchObject({ remoteLogoutSucceeded: false })
        const status = agents.status('antigravity~work')
        expect(status.signIn).toBe('signed-in')
        expect(status.account?.email).toBe('work@example.com')
        expect(status.isolation?.tokenPresent).toBe(true)
      } finally {
        if (usePosixReadOnlyDir) await chmod(cliDir, 0o700)
        else await rm(blockingDir, { recursive: true, force: true })
        await agents.stopAll()
      }
    }
  })

  it('drops limits and marks administrator-managed when Workspace Team usage returns empty buckets', async () => {
    const dir = await tempFolder('kettu-agy-team-admin-quota-')
    const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)

    const folder = await tempFolder('kettu-agy-team-home-')
    const platform = process.platform === 'win32' ? 'win32' : 'darwin'
    const unifiedTokenFile = antigravityUnifiedTokenFile(folder, platform)
    await mkdir(path.dirname(unifiedTokenFile), { recursive: true })
    await writeFile(
      unifiedTokenFile,
      JSON.stringify({
        token: {
          access_token: 'ya29.team-access',
          refresh_token: '1//team-refresh',
          token_type: 'Bearer',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        unified: true,
        id_token_email: 'dev@company.com',
        user_tier: 'ws-gemini-teams-premium-tier',
        tier_display_name: 'Gemini Teams Premium',
      }),
      'utf8',
    )

    const teamUsageJson = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description:
                'Your Gemini usage draws from your quota, with optional pay-as-you-go overages managed by your administrator. Contact your administrator for usage details.',
              buckets: [],
            },
            {
              name: 'Third-Party Models',
              description:
                'Not included in base quota. Usage is billed pay-as-you-go. Contact your administrator for access.',
              buckets: [],
            },
          ],
        },
      },
    })
    let reply = { stdout: teamUsageJson, stderr: '' }
    const runProgram = vi.fn(async (): Promise<ProgramRun> => {
      const output = new TextRing(4096)
      output.push(reply.stdout + reply.stderr)
      return {
        code: reply.stderr ? 1 : 0,
        signal: null,
        timedOut: false,
        aborted: false,
        output,
        stdout: reply.stdout,
      }
    })

    const { agents } = await manager(program, folder, {
      version: '1.6.0',
      runProgram,
    })
    await agents.detectAll()

    await agents.refreshLimits('antigravity~work', { force: true, probePlan: false })
    expect(runProgram).toHaveBeenCalledTimes(1)

    const status = agents.status('antigravity~work')
    expect(status.limits).toEqual([])
    expect(status.balances ?? []).toEqual([])
    expect(status.limitsReason).toBe('administrator-managed')
    expect(status.capabilities.reports).toBe(false)

    const [snapshot] = agents.cachedUsageLimits('antigravity~work')
    expect(snapshot?.limitsUnsupported).toBe(true)
    expect(snapshot?.limitsReason).toBe('administrator-managed')
    expect(snapshot?.hasLimits).toBe(false)

    // Subsequent non-forced refresh skips polling because administrator-managed plans expose no numeric buckets.
    await agents.refreshLimits('antigravity~work')
    expect(runProgram).toHaveBeenCalledTimes(1)

    // A region refusal names its reason, keeps the sign-in and is not read again unasked (#8021).
    reply = {
      stdout: '',
      stderr:
        'Account ineligible: Your current account is not eligible for Antigravity, because it is not currently available in your location.\n',
    }
    await agents.refreshLimits('antigravity~work', { force: true, probePlan: false })
    expect(runProgram).toHaveBeenCalledTimes(2)
    const refused = agents.status('antigravity~work')
    expect(refused.limitsReason).toBe('region-unavailable')
    expect(refused.limitsError).toContain('not available in your region')
    expect(refused.capabilities.reports).toBe(true)
    expect(refused.signIn).not.toBe('required')
    await agents.refreshLimits('antigravity~work')
    expect(runProgram).toHaveBeenCalledTimes(2)

    // A forced read that finds numbers shows them and lets background reads resume (#8829).
    reply = {
      stdout: JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.85 }],
              },
            ],
          },
        },
      }),
      stderr: '',
    }
    await agents.refreshLimits('antigravity~work', { force: true, probePlan: false })
    const restored = agents.status('antigravity~work')
    expect(restored.limits.map((limit) => limit.usedPercent)).toEqual([15])
    expect(restored.limitsReason).toBeUndefined()
    expect(restored.limitsError).toBeUndefined()
    expect(restored.capabilities.reports).toBe(true)
    expect(agents.cachedUsageLimits('antigravity~work')[0]?.limitsUnsupported).toBe(false)

    await agents.stopAll()
  })

  it('prunes legacy persisted fabricated 0% Workspace Team limits during restore so startup clears them immediately (#7411)', async () => {
    const dir = await tempFolder('kettu-agy-team-restore-')
    const program = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const folder = await tempFolder('kettu-agy-team-restore-home-')

    const { agents } = await manager(program, folder, { version: '1.6.0' })
    const now = Date.now()
    agents.restore({
      version: 1,
      agents: {
        'antigravity~work': {
          account: {
            kind: 'account',
            label: 'Gemini Teams Standard',
            email: 'dev@company.com',
          },
          limits: [
            {
              window: 'gemini_models_usage',
              label: 'Usage · Gemini Models',
              usedPercent: 0,
              resetsAt: null,
              state: 'ok',
              observedAt: now,
            },
            {
              window: 'third_party_models_usage',
              label: 'Usage · Third-Party Models',
              usedPercent: 0,
              resetsAt: null,
              state: 'ok',
              observedAt: now,
            },
          ],
          signIn: 'oauth-personal',
        },
        antigravity: {
          account: {
            kind: 'account',
            label: 'Google AI Pro',
            email: 'personal@example.com',
          },
          limits: [
            {
              window: 'five_hour_gemini_models',
              label: '5-hour · Gemini Models',
              usedPercent: 0,
              resetsAt: null,
              state: 'ok',
              observedAt: now,
            },
          ],
          signIn: 'oauth-personal',
        },
      },
    })

    expect(agents.status('antigravity~work').limits).toEqual([])
    expect(agents.cachedUsageLimits('antigravity~work')[0]?.limitsReadAt).toBeNull()
    // Timed consumer 0% buckets remain untouched across restarts.
    expect(agents.status('antigravity').limits).toHaveLength(1)
    expect(agents.status('antigravity').limits[0]?.window).toBe('five_hour_gemini_models')

    await agents.stopAll()
  })
})
