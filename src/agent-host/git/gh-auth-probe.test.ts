import { describe, expect, it, vi } from 'vitest'
import type { GitTools } from '@shared/git'
import type { Exec, ExecResult } from './exec'
import { classifyGhAuthStatus, probeTools, probeToolsDetailed } from './gh'
import { createGitService, TOOLS_TRANSIENT_CACHE_MS } from './service'

function ok(stdout: string, stderr = ''): ExecResult {
  return { code: 0, stdout, stderr, failure: null, message: '' }
}

function fail(partial: Partial<ExecResult>): ExecResult {
  return {
    code: 1,
    stdout: '',
    stderr: '',
    failure: null,
    message: '',
    ...partial,
  }
}

function jsonHosts(entries: Record<string, unknown[]>): ExecResult {
  return ok(JSON.stringify({ hosts: entries }))
}

describe('classifyGhAuthStatus (#3390)', () => {
  it('recognizes signed-in JSON output including multi-account with inactive error', () => {
    expect(
      classifyGhAuthStatus(
        jsonHosts({
          'github.com': [
            {
              state: 'error',
              error: 'non-200 OK status code: 401 Unauthorized',
              active: false,
              host: 'github.com',
              login: 'old-user',
              tokenSource: 'keyring',
            },
            {
              state: 'success',
              active: true,
              host: 'github.com',
              login: 'octocat',
              tokenSource: 'keyring',
            },
          ],
        }),
      ),
    ).toEqual({ kind: 'ready', account: 'octocat' })
  })

  it('recognizes genuine signed-out states in JSON and plain-text output', () => {
    const cases: ExecResult[] = [
      jsonHosts({}),
      jsonHosts({
        'github.example.com': [{ state: 'success', active: true, login: 'corp' }],
      }),
      jsonHosts({
        'github.com': [
          {
            state: 'error',
            error:
              'non-200 OK status code: 401 Unauthorized body: "{\\"message\\":\\"Bad credentials\\",\\"status\\":\\"401\\"}"',
            active: true,
            host: 'github.com',
            login: '',
            tokenSource: 'GH_TOKEN',
          },
        ],
      }),
      fail({ stderr: 'You are not logged into any GitHub hosts. To log in, run: gh auth login\n' }),
      fail({ stderr: 'You are not logged into any accounts on github.com\n' }),
      fail({ stderr: 'To get started with GitHub CLI, please run:  gh auth login\n' }),
      fail({
        stderr:
          'github.com\n  X Failed to log in to github.com account octocat (keyring)\n  - Active account: true\n  - The token in keyring is invalid.\n',
      }),
      fail({ stderr: 'gh: Bad credentials (HTTP 401)\n' }),
    ]

    for (const result of cases) {
      expect(classifyGhAuthStatus(result)).toEqual({ kind: 'signed-out' })
    }
  })

  it('classifies transient network errors and timeouts as transient rather than signed-out', () => {
    const jsonTransientErrors = [
      'Get "https://api.github.com/": EOF',
      'Get "https://api.github.com/": read tcp 127.0.0.1:52567->127.0.0.1:52565: read: connection reset by peer',
      'Get "https://api.github.com/": proxyconnect tcp: dial tcp 127.0.0.1:1: connect: connection refused',
      'Get "https://api.github.com/": dial tcp: lookup api.github.com: no such host',
      'Get "https://api.github.com/": net/http: TLS handshake timeout',
      'Get "https://api.github.com/": context deadline exceeded (Client.Timeout exceeded while awaiting headers)',
      'non-200 OK status code: 502 Bad Gateway',
      'non-200 OK status code: 503 Service Unavailable',
    ]

    for (const error of jsonTransientErrors) {
      expect(
        classifyGhAuthStatus(
          jsonHosts({
            'github.com': [
              {
                state: 'error',
                error,
                active: true,
                host: 'github.com',
                login: 'octocat',
                tokenSource: 'keyring',
              },
            ],
          }),
        ),
      ).toEqual({ kind: 'transient', account: 'octocat', hasCredentials: true })
    }

    expect(
      classifyGhAuthStatus(
        fail({ code: null, failure: 'timeout', message: 'timed out after 10000 ms' }),
      ),
    ).toEqual({ kind: 'transient', account: null, hasCredentials: false })

    expect(classifyGhAuthStatus(fail({ stderr: 'Get "https://api.github.com/": EOF\n' }))).toEqual({
      kind: 'transient',
      account: null,
      hasCredentials: false,
    })

    expect(
      classifyGhAuthStatus(
        fail({
          stderr:
            'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n',
        }),
      ),
    ).toEqual({ kind: 'transient', account: null, hasCredentials: false })
  })

  it('recognizes ready active account in legacy plain-text output even when another account failed', () => {
    expect(
      classifyGhAuthStatus(
        fail({
          stderr: [
            'github.com',
            '  Logged in to github.com account octocat (keyring)',
            '  - Active account: true',
            '  Failed to log in to github.com account stale-bot (keyring)',
            '  - Active account: false',
            '  - The token in keyring is invalid.',
          ].join('\n'),
        }),
      ),
    ).toEqual({ kind: 'ready', account: 'octocat' })
  })
})

describe('probeToolsDetailed and probeTools (#3390)', () => {
  it('falls back to plain-text gh auth status when older gh does not support --json', async () => {
    const calls: string[][] = []
    const exec: Exec = async (file, args) => {
      calls.push([file, ...args])
      if (file === 'git' && args[0] === '--version') return ok('git version 2.50.0\n')
      if (file === 'gh' && args[0] === '--version') return ok('gh version 2.60.0 (2024-10-01)\n')
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'status') {
        if (args.includes('--json')) {
          return fail({ stderr: 'unknown flag: --json\nUsage:  gh auth status [flags]\n' })
        }
        return ok('github.com\n  Logged in to github.com account legacy-user (keyring)\n')
      }
      return fail({ stderr: `unexpected: ${file} ${args.join(' ')}` })
    }

    const result = await probeToolsDetailed(exec, '/tmp')
    expect(result).toEqual({
      tools: {
        git: { found: true, version: '2.50.0' },
        gh: { state: 'ready', version: '2.60.0', account: 'legacy-user' },
      },
      transient: false,
    })
    expect(calls.filter((c) => c[0] === 'gh' && c[1] === 'auth' && c[2] === 'status')).toHaveLength(
      2,
    )
  })

  it('uses offline gh auth token check on timeout to confirm signed-out only when no local token exists', async () => {
    const noTokenExec: Exec = async (file, args) => {
      if (file === 'git' && args[0] === '--version') return ok('git version 2.50.0\n')
      if (file === 'gh' && args[0] === '--version') return ok('gh version 2.105.0\n')
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'status') {
        return fail({ code: null, failure: 'timeout', message: 'timed out after 10000 ms' })
      }
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'token') {
        return fail({ stderr: 'no oauth token found for github.com\n' })
      }
      return fail({ stderr: 'unexpected' })
    }

    expect(await probeToolsDetailed(noTokenExec, '/tmp')).toEqual({
      tools: {
        git: { found: true, version: '2.50.0' },
        gh: { state: 'signed-out', version: '2.105.0', account: null },
      },
      transient: false,
    })

    const hasTokenExec: Exec = async (file, args) => {
      if (file === 'git' && args[0] === '--version') return ok('git version 2.50.0\n')
      if (file === 'gh' && args[0] === '--version') return ok('gh version 2.105.0\n')
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'status') {
        return fail({ code: null, failure: 'timeout', message: 'timed out after 10000 ms' })
      }
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'token') {
        return ok('gho_local_keyring_token\n')
      }
      return fail({ stderr: 'unexpected' })
    }

    expect(await probeToolsDetailed(hasTokenExec, '/tmp')).toEqual({
      tools: {
        git: { found: true, version: '2.50.0' },
        gh: { state: 'ready', version: '2.105.0', account: null },
      },
      transient: true,
    })
  })

  it('does not treat timeout as signed-out even if offline token check is unsupported or fails', async () => {
    const exec: Exec = async (file, args) => {
      if (file === 'git' && args[0] === '--version') return ok('git version 2.50.0\n')
      if (file === 'gh' && args[0] === '--version') return ok('gh version 2.105.0\n')
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'status') {
        return fail({ code: null, failure: 'timeout', message: 'timed out after 10000 ms' })
      }
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'token') {
        return fail({ stderr: 'unknown flag: --no-refresh\n' })
      }
      return fail({ stderr: 'unexpected' })
    }

    const detailed = await probeToolsDetailed(exec, '/tmp')
    expect(detailed.transient).toBe(true)
    expect(detailed.tools.gh.state).toBe('ready')
    expect((await probeTools(exec, '/tmp')).gh.state).toBe('ready')
  })

  it('preserves previous signed-in account when a re-probe hits transient timeout or EOF', async () => {
    const previous: GitTools = {
      git: { found: true, version: '2.50.0' },
      gh: { state: 'ready', version: '2.105.0', account: 'octocat' },
    }
    const exec: Exec = async (file, args) => {
      if (file === 'git' && args[0] === '--version') return ok('git version 2.50.0\n')
      if (file === 'gh' && args[0] === '--version') return ok('gh version 2.105.0\n')
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'status') {
        return fail({ code: null, failure: 'timeout', message: 'timed out after 10000 ms' })
      }
      return fail({ stderr: 'unexpected' })
    }

    expect(await probeToolsDetailed(exec, '/tmp', previous)).toEqual({
      tools: {
        git: { found: true, version: '2.50.0' },
        gh: { state: 'ready', version: '2.105.0', account: 'octocat' },
      },
      transient: true,
    })
  })
})

describe('GitService tools caching and recovery on transient auth probe failures (#3390)', () => {
  it('does not permanently cache transient EOF or timeout as signed-out and recovers on retry', async () => {
    let clock = 1_000_000
    let mode: 'timeout' | 'eof' | 'ready' = 'timeout'
    let statusProbes = 0

    const exec: Exec = async (file, args) => {
      if (file === 'git' && args[0] === '--version') return ok('git version 2.50.0\n')
      if (file === 'gh' && args[0] === '--version') return ok('gh version 2.105.0\n')
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'status') {
        statusProbes += 1
        if (mode === 'timeout') {
          return fail({ code: null, failure: 'timeout', message: 'timed out after 10000 ms' })
        }
        if (mode === 'eof') {
          return jsonHosts({
            'github.com': [
              {
                state: 'error',
                error: 'Get "https://api.github.com/": EOF',
                active: true,
                host: 'github.com',
                login: 'octocat',
                tokenSource: 'keyring',
              },
            ],
          })
        }
        return jsonHosts({
          'github.com': [
            {
              state: 'success',
              active: true,
              host: 'github.com',
              login: 'octocat',
              tokenSource: 'keyring',
            },
          ],
        })
      }
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'token') {
        return ok('gho_local_token\n')
      }
      return fail({ stderr: `unexpected: ${file} ${args.join(' ')}` })
    }

    const service = createGitService({ env: {}, log: () => {} }, { exec, now: () => clock })
    const updates: GitTools[] = []
    service.onTools((tools) => updates.push(tools))

    try {
      // Initial probe times out: must NOT be reported as signed-out.
      const first = await service.tools()
      expect(first.gh).toEqual({ state: 'ready', version: '2.105.0', account: null })
      expect(statusProbes).toBe(1)

      // Within the short transient TTL, avoid hammering gh auth status.
      clock += Math.floor(TOOLS_TRANSIENT_CACHE_MS / 2)
      expect(await service.tools()).toEqual(first)
      expect(statusProbes).toBe(1)

      // Once the short transient TTL elapses, re-probe runs; EOF still does not flip to signed-out.
      mode = 'eof'
      clock += TOOLS_TRANSIENT_CACHE_MS
      const second = await service.tools()
      expect(second.gh).toEqual({ state: 'ready', version: '2.105.0', account: 'octocat' })
      expect(statusProbes).toBe(2)
      expect(updates).toHaveLength(1)
      expect(updates[0]?.gh.account).toBe('octocat')

      // Network recovers: next probe after short TTL settles and caches permanently.
      mode = 'ready'
      clock += TOOLS_TRANSIENT_CACHE_MS
      const settled = await service.tools()
      expect(settled.gh).toEqual({ state: 'ready', version: '2.105.0', account: 'octocat' })
      expect(statusProbes).toBe(3)

      // Settled ready state is cached long-term.
      clock += 60 * 60_000
      expect(await service.tools()).toEqual(settled)
      expect(statusProbes).toBe(3)
    } finally {
      await service.dispose()
    }
  })

  it('preserves last known signed-in state when reloadTools hits a transient error, then updates on genuine sign-out', async () => {
    let clock = 2_000_000
    let mode: 'ready' | 'eof' | 'signed-out' = 'ready'
    let statusProbes = 0

    const exec: Exec = async (file, args) => {
      if (file === 'git' && args[0] === '--version') return ok('git version 2.50.0\n')
      if (file === 'gh' && args[0] === '--version') return ok('gh version 2.105.0\n')
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'status') {
        statusProbes += 1
        if (mode === 'ready') {
          return jsonHosts({
            'github.com': [
              {
                state: 'success',
                active: true,
                host: 'github.com',
                login: 'octocat',
                tokenSource: 'keyring',
              },
            ],
          })
        }
        if (mode === 'eof') {
          return fail({ stderr: 'Get "https://api.github.com/": EOF\n' })
        }
        return jsonHosts({})
      }
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'token') {
        return ok('gho_local_token\n')
      }
      return fail({ stderr: `unexpected: ${file} ${args.join(' ')}` })
    }

    const service = createGitService({ env: {}, log: () => {} }, { exec, now: () => clock })
    const updates: GitTools[] = []
    service.onTools((tools) => updates.push(tools))

    try {
      expect((await service.tools()).gh).toEqual({
        state: 'ready',
        version: '2.105.0',
        account: 'octocat',
      })
      expect(statusProbes).toBe(1)

      // Re-probe hits EOF: keep known signed-in state and account, do not emit signed-out.
      mode = 'eof'
      const reloaded = await service.reloadTools()
      expect(reloaded.gh).toEqual({ state: 'ready', version: '2.105.0', account: 'octocat' })
      expect(updates).toEqual([])
      expect(statusProbes).toBe(2)

      // After transient TTL elapses and user genuinely signed out, transition cleanly to signed-out.
      mode = 'signed-out'
      clock += TOOLS_TRANSIENT_CACHE_MS
      const signedOut = await service.tools()
      expect(signedOut.gh).toEqual({ state: 'signed-out', version: '2.105.0', account: null })
      expect(updates.map((t) => t.gh.state)).toEqual(['signed-out'])
      expect(statusProbes).toBe(3)

      // Genuine signed-out is cached without spamming gh auth status.
      clock += 60 * 60_000
      expect((await service.tools()).gh.state).toBe('signed-out')
      expect(statusProbes).toBe(3)
    } finally {
      await service.dispose()
    }
  })

  it('allows issue lookup retry to recover immediately after an initial transient probe failure', async () => {
    const ISSUE_URL = 'https://github.com/KettuAI/Kettu/issues/3390'
    let networkOnline = false
    const apiCalls = vi.fn(() =>
      networkOnline
        ? ok(
            JSON.stringify({
              data: {
                repository: {
                  issueOrPullRequest: {
                    __typename: 'Issue',
                    url: ISSUE_URL,
                    number: 3390,
                    title: 'Fix gh auth probe transient cache',
                    state: 'OPEN',
                    stateReason: null,
                    status: null,
                    createdAt: '2026-12-01T00:00:00Z',
                    closedAt: null,
                    author: { __typename: 'User', login: 'octocat', name: 'Octocat' },
                    labels: { totalCount: 0, nodes: [] },
                    comments: { totalCount: 1 },
                    closedByPullRequestsReferences: { nodes: [] },
                  },
                },
              },
            }),
          )
        : fail({ stderr: 'Post "https://api.github.com/graphql": EOF\n' }),
    )

    const exec: Exec = async (file, args) => {
      if (file === 'git' && args[0] === '--version') return ok('git version 2.50.0\n')
      if (file === 'gh' && args[0] === '--version') return ok('gh version 2.105.0\n')
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'status') {
        return networkOnline
          ? jsonHosts({
              'github.com': [
                {
                  state: 'success',
                  active: true,
                  host: 'github.com',
                  login: 'octocat',
                  tokenSource: 'keyring',
                },
              ],
            })
          : fail({ code: null, failure: 'timeout', message: 'timed out after 10000 ms' })
      }
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'token') {
        return ok('gho_local_token\n')
      }
      if (file === 'gh' && args[0] === 'api') return apiCalls()
      return fail({ stderr: `unexpected: ${file} ${args.join(' ')}` })
    }

    const service = createGitService({ env: {}, log: () => {} }, { exec })
    try {
      // Cold start while offline: tools does not misreport signed-out, and issue fails with network error.
      expect((await service.tools()).gh.state).toBe('ready')
      await expect(service.issue(ISSUE_URL)).rejects.toThrow(/EOF/)
      expect(apiCalls).toHaveBeenCalledTimes(1)

      // Network recovers: explicit retry (fresh=true) re-probes tools immediately and loads the issue.
      networkOnline = true
      const lookup = await service.issue(ISSUE_URL, true)
      expect(lookup.kind).toBe('issue')
      if (lookup.kind === 'issue') {
        expect(lookup.issue.number).toBe(3390)
      }
      expect((await service.tools()).gh).toEqual({
        state: 'ready',
        version: '2.105.0',
        account: 'octocat',
      })
    } finally {
      await service.dispose()
    }
  })

  it('coalesces concurrent tools probes during a slow transient timeout', async () => {
    let statusCalls = 0
    let resolveStatus!: (result: ExecResult) => void
    const exec: Exec = async (file, args) => {
      if (file === 'git' && args[0] === '--version') return ok('git version 2.50.0\n')
      if (file === 'gh' && args[0] === '--version') return ok('gh version 2.105.0\n')
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'status') {
        statusCalls += 1
        return new Promise<ExecResult>((resolve) => {
          resolveStatus = resolve
        })
      }
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'token') {
        return ok('gho_local_token\n')
      }
      return fail({ stderr: `unexpected: ${file} ${args.join(' ')}` })
    }

    const service = createGitService({ env: {}, log: () => {} }, { exec })
    try {
      const a = service.tools()
      const b = service.tools()
      await new Promise((r) => setTimeout(r, 10))
      resolveStatus(fail({ code: null, failure: 'timeout', message: 'timed out after 10000 ms' }))
      const [ra, rb] = await Promise.all([a, b])
      expect(ra).toEqual(rb)
      expect(ra.gh.state).toBe('ready')
      expect(statusCalls).toBe(1)
    } finally {
      await service.dispose()
    }
  })

  it('invalidates transient cache early if a subsequent gh stack call reports gh-signed-out', async () => {
    const STACK_URL = 'https://github.com/acme/app/stacks/7'
    const clock = 3_000_000
    let statusProbes = 0
    const exec: Exec = async (file, args) => {
      if (file === 'git' && args[0] === '--version') return ok('git version 2.50.0\n')
      if (file === 'gh' && args[0] === '--version') return ok('gh version 2.105.0\n')
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'status') {
        statusProbes += 1
        if (statusProbes === 1) {
          return fail({ code: null, failure: 'timeout', message: 'timed out after 10000 ms' })
        }
        return jsonHosts({})
      }
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'token') {
        return ok('gho_revoked_local_token\n')
      }
      if (file === 'gh' && args[0] === 'api') {
        return fail({ stderr: 'gh: Bad credentials (HTTP 401)\n' })
      }
      return fail({ stderr: `unexpected: ${file} ${args.join(' ')}` })
    }

    const service = createGitService({ env: {}, log: () => {} }, { exec, now: () => clock })
    const updates: GitTools[] = []
    service.onTools((tools) => updates.push(tools))

    try {
      expect((await service.tools()).gh.state).toBe('ready')
      expect(statusProbes).toBe(1)

      // Actual gh call hits 401 -> immediately expires the transient cache without waiting for TTL.
      expect(await service.stack(STACK_URL)).toEqual({
        kind: 'unavailable',
        reason: 'gh-signed-out',
      })

      expect((await service.tools()).gh.state).toBe('signed-out')
      expect(statusProbes).toBe(2)
      expect(updates.map((t) => t.gh.state)).toEqual(['signed-out'])
    } finally {
      await service.dispose()
    }
  })
})
