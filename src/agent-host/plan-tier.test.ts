import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readClaudeProfile } from './plan-tier'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('readClaudeProfile', () => {
  it('从 .claude.json 同步解析套餐、邮箱、倍率与稳定 accountUuid / organizationUuid', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-plan-tier-'))
    tempDirs.push(dir)
    const file = path.join(dir, '.claude.json')
    await writeFile(
      file,
      JSON.stringify({
        oauthAccount: {
          emailAddress: 'alice@example.com',
          planDisplayName: 'Claude Ultra',
          organizationRateLimitTier: 'default_claude_max_20x',
          accountUuid: 'acc-uuid-123',
          organizationUuid: 'org-uuid-456',
        },
      }),
    )

    const profile = await readClaudeProfile(file, () => {})
    expect(profile).toEqual({
      email: 'alice@example.com',
      plan: 'Claude Ultra',
      tier: '20x',
      accountId: 'acc-uuid-123',
      orgId: 'org-uuid-456',
    })
  })
})
