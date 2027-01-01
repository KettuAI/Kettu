// The git service's looks at gh: an answer that ends after a later look has answered is stale.

import { describe, expect, it, vi } from 'vitest'
import type { Exec, ExecResult } from './exec'
import { createGitService } from './service'

function ok(stdout: string): ExecResult {
  return { code: 0, stdout, stderr: '', failure: null, message: '' }
}

function status(login: string): ExecResult {
  const entry = {
    state: 'success',
    active: true,
    host: 'github.com',
    login,
    tokenSource: 'keyring',
    gitProtocol: 'https',
  }
  return ok(JSON.stringify({ hosts: { 'github.com': [entry] } }))
}

describe('looking at gh', () => {
  it('never lets a look that ends late undo what a later one found', async () => {
    const answers: ((result: ExecResult) => void)[] = []
    const tokensFor: string[] = []
    let looks = 0
    const exec = vi.fn<Exec>(async (file, args) => {
      if (file === 'git') return ok('git version 2.50.0')
      if (args[0] === '--version') return ok('gh version 2.97.0 (2026-11-01)')
      if (args[0] === 'auth' && args[1] === 'status') {
        looks++
        // The second look is slow and saw the account before a switch.
        if (looks === 2) return new Promise<ExecResult>((resolve) => answers.push(resolve))
        return status('new')
      }
      if (args[0] === 'auth' && args[1] === 'token') tokensFor.push(args.at(-1)!)
      // No token for any account, so neither comment goes up.
      return { code: 1, stdout: '', stderr: 'unknown flag', failure: null, message: '' }
    })
    const service = createGitService({ env: {}, log: () => {} }, { exec })
    try {
      expect((await service.tools()).gh.account).toBe('new')
      const url = 'https://github.com/KettuAI/Kettu/issues/1'
      // Each comment looks at gh with a look of its own, the two at once; the first is for the
      // account its slow look will report, which the later look has found switched away.
      const slow = service.commentOnReference(url, 'a', 'old').catch((error: unknown) => error)
      const quick = service.commentOnReference(url, 'b', 'new').catch(() => {})
      await vi.waitFor(() => expect(looks).toBe(3))
      await quick
      expect(answers).toHaveLength(1)
      answers[0]!(status('old'))
      // Overtaken, its look confirms nothing, so the comment never reaches for that account's token.
      expect(await slow).toMatchObject({ data: { reason: 'account-unconfirmed' } })
      expect(tokensFor).not.toContain('old')
      expect((await service.tools()).gh.account).toBe('new')
    } finally {
      service.dispose()
    }
  })
})
