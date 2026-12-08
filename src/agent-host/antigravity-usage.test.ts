import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ProgramOptions, ProgramRun } from './adapter-install'
import { spawnArguments } from './agent-process'
import { antigravityTokenFile, antigravityUsageProbeHome } from './antigravity-token'
import {
  antigravityAuthFailureKind,
  readAntigravityUsage,
  type AntigravityUsageDeps,
} from './antigravity-usage'
import { AgentRequestError } from './connection'
import { needsShell } from './find-command'
import { TextRing } from './ring'

const NOW = Date.UTC(2026, 10, 30, 18, 0, 0)

const usageReply = {
  conversation_id: '',
  status: 'SUCCESS',
  duration_seconds: 0,
  num_turns: 0,
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
          buckets: [
            {
              id: 'gemini-weekly',
              window: 'weekly',
              remaining_fraction: 0.94,
              reset_time: '2026-12-07T15:20:27Z',
            },
            {
              id: 'gemini-5h',
              window: '5h',
              remaining_fraction: 0.8,
              reset_time: '2026-11-30T20:20:27Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, GPT-OSS 120B',
          buckets: [
            {
              id: '3p-weekly',
              window: 'weekly',
              remaining_fraction: 1,
              reset_time: '1970-01-01T00:00:00Z',
            },
          ],
        },
      ],
    },
  },
}

function finished(stdout: string, overrides: Partial<ProgramRun> = {}, stderr = ''): ProgramRun {
  const output = new TextRing(16 * 1024)
  if (stdout) output.push(stdout)
  if (stderr) output.push(stderr)
  return {
    code: 0,
    signal: null,
    stdout,
    output,
    timedOut: false,
    aborted: false,
    ...overrides,
  }
}

function deps(
  run: (options: ProgramOptions) => Promise<ProgramRun>,
  overrides: Partial<AntigravityUsageDeps> = {},
): AntigravityUsageDeps {
  return {
    name: 'Google Antigravity',
    program: '/usr/local/bin/agy',
    args: [],
    env: { HOME: '/home/me' },
    cwd: '/data/agent-reports',
    platform: 'darwin',
    timeoutMs: 30_000,
    run,
    ...overrides,
  }
}

describe('reading Google Antigravity plan limits with agy usage', () => {
  it('prefers standalone agy usage --json on 1.5.22+ and unknown versions and parses quota groups', async () => {
    const asked: ProgramOptions[] = []
    const read = await readAntigravityUsage(
      deps(
        async (options) => {
          asked.push(options)
          return finished(JSON.stringify(usageReply))
        },
        { version: '1.5.23' },
      ),
      NOW,
    )
    expect(asked).toHaveLength(1)
    expect(asked[0]!.args).toEqual(['usage', '--json'])
    expect(asked[0]!.cwd).toBe('/data/agent-reports')
    expect(asked[0]!.env.HOME).toBe('/home/me')
    expect(asked[0]!.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    expect(read.limits.map((limit) => limit.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
      'seven_day_claude_and_gpt_models',
    ])
    expect(read.limits[2]!.resetsAt).toBeNull()
    expect(read.balances).toEqual([])
  })

  it('skips agy usage --json and calls agy -p /usage directly on versions below 1.5.22', async () => {
    const asked: ProgramOptions[] = []
    await readAntigravityUsage(
      deps(
        async (options) => {
          asked.push(options)
          return finished(JSON.stringify(usageReply))
        },
        { version: '1.5.21' },
      ),
      NOW,
    )
    expect(asked).toHaveLength(1)
    expect(asked[0]!.args).toEqual(['-p', '/usage', '--output-format', 'json'])
    expect(asked[0]!.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
  })

  it('falls back from agy usage --json to agy -p /usage when the binary rejects the subcommand', async () => {
    const asked: ProgramOptions[] = []
    const read = await readAntigravityUsage(
      deps(async (options) => {
        asked.push(options)
        if (options.args[0] === 'usage') {
          return finished(
            '',
            { code: 2 },
            'Error: unexpected argument "usage".\nPrompts are read only from -p/--print.\n',
          )
        }
        return finished(JSON.stringify(usageReply))
      }),
      NOW,
    )
    expect(asked.map((call) => call.args)).toEqual([
      ['usage', '--json'],
      ['-p', '/usage', '--output-format', 'json'],
    ])
    expect(read.limits).toHaveLength(3)
  })

  it('aborts immediately with auth_required on both print-mode and agy usage sign-in prompts without falling back', async () => {
    let aborted = false
    await expect(
      readAntigravityUsage(
        deps(async (options) => {
          options.onOutput?.('Authentication required. Opening browser...')
          aborted = options.signal?.aborted === true
          return finished('', { code: null, signal: 'SIGTERM' })
        }),
        NOW,
      ),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof AgentRequestError && error.kind === 'auth_required',
    )
    expect(aborted).toBe(true)

    const asked: ProgramOptions[] = []
    await expect(
      readAntigravityUsage(
        deps(
          async (options) => {
            asked.push(options)
            const msg =
              'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n'
            options.onOutput?.(msg)
            return finished('', { code: 1 }, msg)
          },
          { version: '1.5.23' },
        ),
        NOW,
      ),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof AgentRequestError && error.kind === 'auth_required',
    )
    expect(asked).toHaveLength(1)
  })

  it('surfaces agy JSON error replies, CLI stderr errors, timeouts, and non-JSON exits without falling back', async () => {
    await expect(
      readAntigravityUsage(
        deps(async () => finished(JSON.stringify({ status: 'ERROR', error: 'quota unavailable' }))),
        NOW,
      ),
    ).rejects.toThrow('quota unavailable')

    const apiKeyCalls: ProgramOptions[] = []
    await expect(
      readAntigravityUsage(
        deps(async (options) => {
          apiKeyCalls.push(options)
          return finished(
            '',
            { code: 2 },
            'error: usage is not available with a Gemini API key; see https://aistudio.google.com/usage\n',
          )
        }),
        NOW,
      ),
    ).rejects.toThrow('usage is not available with a Gemini API key')
    expect(apiKeyCalls).toHaveLength(1)

    await expect(
      readAntigravityUsage(
        deps(async () => finished('', { timedOut: true, code: null })),
        NOW,
      ),
    ).rejects.toThrow(/30/)

    await expect(
      readAntigravityUsage(
        deps(async () => finished('not json', { code: 2 })),
        NOW,
      ),
    ).rejects.toThrow(/2/)
  })

  it('disables agy background auto-update without duplicate env keys on Windows', async () => {
    const asked: ProgramOptions[] = []
    const originalEnv: Record<string, string> = {
      USERPROFILE: 'C:\\Users\\me',
      agy_cli_disable_auto_update: 'false',
    }
    await readAntigravityUsage(
      {
        ...deps(async (options) => {
          asked.push(options)
          return finished(JSON.stringify(usageReply))
        }),
        platform: 'win32',
        env: originalEnv,
      },
      NOW,
    )
    expect(asked).toHaveLength(1)
    const keys = Object.keys(asked[0]!.env).filter(
      (k) => k.toUpperCase() === 'AGY_CLI_DISABLE_AUTO_UPDATE',
    )
    expect(keys).toEqual(['AGY_CLI_DISABLE_AUTO_UPDATE'])
    expect(asked[0]!.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    expect(originalEnv.agy_cli_disable_auto_update).toBe('false')
  })

  it('resolves bare agy to a Windows .cmd npm shim on PATH so runProgram uses cmd.exe quoting', async () => {
    const asked: ProgramOptions[] = []
    const shim = 'C:\\Program Files\\npm\\agy.cmd'
    await readAntigravityUsage(
      {
        ...deps(async (options) => {
          asked.push(options)
          return finished(JSON.stringify(usageReply))
        }),
        program: 'agy',
        platform: 'win32',
        env: {
          Path: 'C:\\Windows\\System32;C:\\Program Files\\npm',
          PATHEXT: '.COM;.EXE;.BAT;.CMD',
          USERPROFILE: 'C:\\Users\\me',
        },
        isExecutable: async (file) => file.toLowerCase() === shim.toLowerCase(),
      },
      NOW,
    )

    expect(asked).toHaveLength(1)
    expect(asked[0]!.program).toBe(shim)
    expect(needsShell(asked[0]!.program, 'win32')).toBe(true)
    const spawned = spawnArguments({
      command: asked[0]!.program,
      args: [...asked[0]!.args],
      env: {},
      shell: needsShell(asked[0]!.program, 'win32'),
      display: { command: asked[0]!.program, args: [...asked[0]!.args], env: {} },
    })
    expect(spawned).toEqual({
      file: '"C:\\Program Files\\npm\\agy.cmd" usage --json',
      args: [],
      shell: true,
    })
  })

  it('resolves bare agy from Windows installer directories when absent from PATH', async () => {
    const asked: ProgramOptions[] = []
    const geminiBin = 'C:\\Users\\me\\.gemini\\bin\\agy.exe'
    await readAntigravityUsage(
      {
        ...deps(async (options) => {
          asked.push(options)
          return finished(JSON.stringify(usageReply))
        }),
        program: 'agy',
        platform: 'win32',
        env: {
          Path: 'C:\\Windows\\System32',
          LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
          USERPROFILE: 'C:\\Users\\me',
        },
        isExecutable: async (file) => file.toLowerCase() === geminiBin.toLowerCase(),
      },
      NOW,
    )

    expect(asked).toHaveLength(1)
    expect(asked[0]!.program).toBe(geminiBin)
    expect(needsShell(asked[0]!.program, 'win32')).toBe(false)
  })

  it('completes extensionless Windows paths via PATHEXT and skips probing already resolved paths', async () => {
    const asked: ProgramOptions[] = []
    const customCmd = 'D:\\Custom Tools\\agy.cmd'
    await readAntigravityUsage(
      {
        ...deps(async (options) => {
          asked.push(options)
          return finished(JSON.stringify(usageReply))
        }),
        program: 'D:\\Custom Tools\\agy',
        platform: 'win32',
        env: { PATHEXT: '.EXE;.CMD' },
        isExecutable: async (file) => file.toLowerCase() === customCmd.toLowerCase(),
      },
      NOW,
    )
    expect(asked[0]!.program).toBe(customCmd)
    expect(needsShell(asked[0]!.program, 'win32')).toBe(true)

    const probe = vi.fn(async () => false)
    const resolvedExe = 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe'
    await readAntigravityUsage(
      {
        ...deps(async (options) => {
          asked.push(options)
          return finished(JSON.stringify(usageReply))
        }),
        program: resolvedExe,
        platform: 'win32',
        env: {},
        isExecutable: probe,
      },
      NOW,
    )
    expect(asked[1]!.program).toBe(resolvedExe)
    expect(probe).not.toHaveBeenCalled()
  })

  it('maps OAuth refresh_token client mismatches and revocations to auth_required with clear guidance', async () => {
    await expect(
      readAntigravityUsage(
        deps(async () =>
          finished(
            '',
            { code: 1 },
            'Error: oauth2: "unauthorized_client" Unauthorized (client_id mismatch)\n',
          ),
        ),
        NOW,
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AgentRequestError &&
        error.kind === 'auth_required' &&
        /OAuth Client ID/i.test(error.message) &&
        /unauthorized_client/i.test(error.message),
    )

    await expect(
      readAntigravityUsage(
        deps(async () =>
          finished(
            JSON.stringify({
              status: 'ERROR',
              error: 'oauth2: "invalid_grant" Token has been expired or revoked',
            }),
          ),
        ),
        NOW,
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AgentRequestError &&
        error.kind === 'auth_required' &&
        /invalid_grant/i.test(error.message),
    )
  })

  it('runs isolated file-token accounts in a conversation-free probe HOME, syncs refreshed tokens, and cleans up the probe token copy', async () => {
    const ownHome = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-probe-'))
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const sourceToken = antigravityTokenFile(ownHome, platform)
    const probeHome = antigravityUsageProbeHome(ownHome, platform)
    const probeToken = antigravityTokenFile(probeHome, platform)
    const staleConvDir = path.join(probeHome, '.gemini', 'antigravity-cli', 'conversations')
    const initialJson = JSON.stringify({ access_token: 'old-access', refresh_token: 'rt-1' })
    const refreshedJson = JSON.stringify({ access_token: 'new-access', refresh_token: 'rt-1' })
    try {
      await mkdir(path.dirname(sourceToken), { recursive: true })
      await writeFile(sourceToken, initialJson, 'utf8')
      // 预先制造残留 conversations 目录，验证执行前会被自动清理以防触发上游 #1884。
      await mkdir(staleConvDir, { recursive: true })
      await writeFile(path.join(staleConvDir, 'stale.pb'), 'stale', 'utf8')

      const asked: ProgramOptions[] = []
      let probeTokenDuringRun: string | null = null
      let convExistsDuringRun = true
      await readAntigravityUsage(
        deps(
          async (options) => {
            asked.push(options)
            probeTokenDuringRun = await readFile(probeToken, 'utf8')
            convExistsDuringRun = await stat(staleConvDir)
              .then(() => true)
              .catch(() => false)
            // 模拟 agy 刷新 OAuth access_token 写回探针目录。
            await writeFile(probeToken, refreshedJson, 'utf8')
            return finished(JSON.stringify(usageReply))
          },
          {
            platform,
            version: '1.5.25',
            isolatedTokenHome: ownHome,
          },
        ),
        NOW,
      )

      expect(asked).toHaveLength(1)
      expect(platform === 'win32' ? asked[0]!.env.USERPROFILE : asked[0]!.env.HOME).toBe(probeHome)
      expect(probeTokenDuringRun).toBe(initialJson)
      expect(convExistsDuringRun).toBe(false)
      // 刷新后的 Token 原子回写到原账号目录，同时探针目录内的临时副本已删除。
      expect(await readFile(sourceToken, 'utf8')).toBe(refreshedJson)
      await expect(stat(probeToken)).rejects.toThrow()

      // 若读取期间原账号被外部切换为另一个 Token，则绝不覆盖切换后的新 Token。
      const switchedJson = JSON.stringify({ access_token: 'account-b', refresh_token: 'rt-b' })
      await readAntigravityUsage(
        deps(
          async () => {
            await writeFile(sourceToken, switchedJson, 'utf8')
            await writeFile(probeToken, JSON.stringify({ access_token: 'stale-refresh' }), 'utf8')
            return finished(JSON.stringify(usageReply))
          },
          {
            platform,
            version: '1.5.25',
            isolatedTokenHome: ownHome,
          },
        ),
        NOW,
      )
      expect(await readFile(sourceToken, 'utf8')).toBe(switchedJson)
      await expect(stat(probeToken)).rejects.toThrow()
    } finally {
      await rm(ownHome, { recursive: true, force: true })
    }
  })

  it('精确区分真实凭据失效（confirmed）与瞬态网络/上游 5xx 故障及 cli 日志超时抖动 (#4555)', async () => {
    // 1. 明确 OAuth invalid_grant 与 401/403 拒绝均标记为 confirmed auth_required。
    await expect(
      readAntigravityUsage(
        deps(async () =>
          finished(
            '',
            { code: 1 },
            'Error: oauth2: "invalid_grant" Token has been expired or revoked\n',
          ),
        ),
        NOW,
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AgentRequestError &&
        error.kind === 'auth_required' &&
        antigravityAuthFailureKind(error) === 'confirmed',
    )

    await expect(
      readAntigravityUsage(
        deps(async () => finished('', { code: 1 }, 'Error: HTTP 401 Unauthorized\n')),
        NOW,
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AgentRequestError &&
        error.kind === 'auth_required' &&
        antigravityAuthFailureKind(error) === 'confirmed',
    )

    // 2. 瞬态网络故障（TLS 超时、EOF、503、socket reset、DNS、代理瞬断）绝不抛出 auth_required，
    //    即使 agy 跳过认证后同时输出了登录提示。
    const transientOutputs = [
      'W1208 09:57:39.431 keyring.go:111] keyringAuth: timed out after 10s, skipping keyring auth\nError: Please sign in to view account usage.\n',
      'Error: oauth2: cannot fetch token: 503 Service Unavailable\n',
      'Error: oauth2: cannot fetch token: Post "https://oauth2.googleapis.com/token": unexpected EOF\n',
      'Error: read tcp 10.0.0.1:443: connection reset by peer (ECONNRESET)\n',
      'Error: proxyconnect tcp: dial tcp 127.0.0.1:7890: connect: connection refused\n',
      'Error: getaddrinfo ENOTFOUND oauth2.googleapis.com\n',
    ]
    for (const stderr of transientOutputs) {
      await expect(
        readAntigravityUsage(
          deps(async (options) => {
            options.onOutput?.(stderr)
            return finished('', { code: 1 }, stderr)
          }),
          NOW,
        ),
      ).rejects.toSatisfy(
        (error: unknown) => error instanceof Error && !(error instanceof AgentRequestError),
      )
    }

    // 3. 还原真实日志现场：agy 标准输出仅打印裸登录提示，但同刻 cli-*.log 写入了 TLS handshake timeout / skipping keyring auth。
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-net-log-'))
    try {
      const logDir = path.join(home, '.gemini', 'antigravity-cli', 'log')
      await mkdir(logDir, { recursive: true })
      await expect(
        readAntigravityUsage(
          deps(
            async (options) => {
              await writeFile(
                path.join(logDir, 'cli-20261208_095729.log'),
                [
                  'I1208 09:57:29.431001 31 keyring.go:64] keyringAuth: loaded token, expired=false',
                  'W1208 09:57:39.431424 1 keyring.go:111] keyringAuth: timed out after 10s, skipping keyring auth',
                  'W1208 09:57:39.432425 31 browser.go:256] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": net/http: TLS handshake timeout',
                ].join('\n'),
                'utf8',
              )
              const prompt =
                'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n'
              options.onOutput?.(prompt)
              return finished('', { code: 1 }, prompt)
            },
            { env: { HOME: home }, platform: 'darwin' },
          ),
          NOW,
        ),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof Error &&
          !(error instanceof AgentRequestError) &&
          /TLS handshake timeout|timed out/i.test(error.message),
      )

      // 4. 若无任何网络错误证据、仅输出裸登录提示，则归为 prompt 级 auth_required，由上层按上下文防锁死处理。
      await rm(logDir, { recursive: true, force: true })
      await expect(
        readAntigravityUsage(
          deps(
            async (options) => {
              const prompt = 'Error: Please sign in to view account usage.\n'
              options.onOutput?.(prompt)
              return finished('', { code: 1 }, prompt)
            },
            { env: { HOME: home }, platform: 'darwin' },
          ),
          NOW,
        ),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof AgentRequestError &&
          error.kind === 'auth_required' &&
          antigravityAuthFailureKind(error) === 'prompt',
      )
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})
