// Which sign-in `gh auth status` reports, from made-up output: a variable's invalid token that
// hides a stored account is named, and no part of a token leaves the probe (#9270).

import { describe, expect, it } from 'vitest'
import type { Exec, ExecResult } from './exec'
import { probeToolsDetailed } from './gh'

const MASKED = 'gho_************************************'

function result(code: number, stdout: string, stderr = ''): ExecResult {
  return { code, stdout, stderr, failure: null, message: code === 0 ? '' : 'exit code 1' }
}

function fakeExec(status: (json: boolean) => ExecResult): Exec {
  return async (file, args) => {
    if (file === 'git') return result(0, 'git version 2.50.0')
    if (file !== 'gh') return { ...result(1, ''), code: null, failure: 'not-found' }
    if (args[0] === '--version') return result(0, 'gh version 2.97.0 (2026-11-01)')
    return status(args.includes('--json'))
  }
}

function entry(tokenSource: string, state: string, active: boolean, login = ''): object {
  const error = state === 'error' ? { error: 'HTTP 401: Bad credentials' } : {}
  return { state, ...error, active, host: 'github.com', login, tokenSource, gitProtocol: 'https' }
}

async function ghOf(...entries: object[]) {
  const status = result(0, JSON.stringify({ hosts: { 'github.com': entries } }))
  return (
    await probeToolsDetailed(
      fakeExec(() => status),
      '/tmp',
    )
  ).tools.gh
}

describe('gh auth status with a token variable', () => {
  it.each(['GH_TOKEN', 'GITHUB_TOKEN'])(
    'names an invalid %s over a stored account',
    async (name) => {
      const gh = await ghOf(entry(name, 'error', true), entry('keyring', 'success', false, 'alice'))
      expect(gh).toMatchObject({ state: 'signed-out', invalidTokenVariable: name })
    },
  )

  it('stays plainly signed out when no stored account works', async () => {
    const signedOut = { state: 'signed-out', version: '2.97.0', account: null }
    expect(await ghOf(entry('GITHUB_TOKEN', 'error', true))).toEqual(signedOut)
    expect(
      await ghOf(entry('GITHUB_TOKEN', 'error', true), entry('keyring', 'error', false, 'alice')),
    ).toEqual(signedOut)
    expect(
      await ghOf(
        entry('keyring', 'error', true, 'alice'),
        entry('keyring', 'success', false, 'bob'),
      ),
    ).toEqual(signedOut)
  })

  it('reads the plain text of older gh and passes on no part of a token', async () => {
    const text = [
      'github.com',
      '  X Failed to log in to github.com using token (GITHUB_TOKEN)',
      '  - Active account: true',
      '  - The token in GITHUB_TOKEN is invalid.',
      '',
      '  ✓ Logged in to github.com account alice (keyring)',
      '  - Active account: false',
      '  - Git operations protocol: https',
      `  - Token: ${MASKED}`,
    ].join('\n')
    const exec = fakeExec((json) => result(1, '', json ? 'unknown flag: --json' : text))
    const probed = await probeToolsDetailed(exec, '/tmp')
    expect(probed.tools.gh).toEqual({
      state: 'signed-out',
      version: '2.97.0',
      account: null,
      invalidTokenVariable: 'GITHUB_TOKEN',
    })
    expect(JSON.stringify(probed)).not.toContain('gho_')
  })
})
