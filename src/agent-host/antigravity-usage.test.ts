import { describe, expect, it } from 'vitest'
import type { ProgramOptions, ProgramRun } from './adapter-install'
import { readAntigravityUsage, type AntigravityUsageDeps } from './antigravity-usage'
import { AgentRequestError } from './connection'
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

function finished(stdout: string, overrides: Partial<ProgramRun> = {}): ProgramRun {
  const output = new TextRing(16 * 1024)
  if (stdout) output.push(stdout)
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

function deps(run: (options: ProgramOptions) => Promise<ProgramRun>): AntigravityUsageDeps {
  return {
    name: 'Google Antigravity',
    program: '/usr/local/bin/agy',
    args: [],
    env: { HOME: '/home/me' },
    cwd: '/data/agent-reports',
    platform: 'darwin',
    timeoutMs: 30_000,
    run,
  }
}

describe('reading Google Antigravity plan limits with agy -p /usage', () => {
  it('runs a single /usage invocation without /credits and parses quota groups', async () => {
    const asked: ProgramOptions[] = []
    const read = await readAntigravityUsage(
      deps(async (options) => {
        asked.push(options)
        return finished(JSON.stringify(usageReply))
      }),
      NOW,
    )
    expect(asked).toHaveLength(1)
    expect(asked[0]!.args).toEqual(['-p', '/usage', '--output-format', 'json'])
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

  it('aborts immediately with auth_required when agy prompts to authenticate', async () => {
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
  })

  it('surfaces agy error replies, timeouts, and non-JSON exits', async () => {
    await expect(
      readAntigravityUsage(
        deps(async () => finished(JSON.stringify({ status: 'ERROR', error: 'quota unavailable' }))),
        NOW,
      ),
    ).rejects.toThrow('quota unavailable')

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
})
