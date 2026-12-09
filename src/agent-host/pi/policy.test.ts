import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildPiPermission, type PiPermissionGatePayload } from './permissions'
import { evaluatePiPermission, PiSessionGrants, type PiPolicyContext } from './policy'

const CWD = '/workspace/project'
const HOME = '/Users/tester'
const PLATFORM = 'darwin' as const

async function evaluate(
  toolName: string,
  input: Record<string, unknown>,
  overrides: Partial<PiPolicyContext> & { parentToolCallId?: string | null } = {},
) {
  const payload: Pick<PiPermissionGatePayload, 'toolName' | 'input' | 'parentToolCallId'> = {
    toolName,
    input,
    parentToolCallId: overrides.parentToolCallId ?? null,
  }
  const details = await buildPiPermission(payload, overrides.cwd ?? CWD, {
    homeDir: overrides.homeDir ?? HOME,
    platform: overrides.platform ?? PLATFORM,
  })
  return evaluatePiPermission(payload, details, {
    mode: overrides.mode ?? 'auto',
    cwd: overrides.cwd ?? CWD,
    enforced: overrides.enforced ?? false,
    grants: overrides.grants,
    additionalDirectories: overrides.additionalDirectories,
    platform: overrides.platform ?? PLATFORM,
    homeDir: overrides.homeDir ?? HOME,
    tempDirs: overrides.tempDirs ?? ['/tmp'],
  })
}

describe('evaluatePiPermission', () => {
  it('enforces default mode: allows workspace reads/searches and asks for edits, commands, and external access', async () => {
    expect(await evaluate('read', { path: 'src/index.ts' }, { mode: 'default' })).toEqual({
      action: 'allow',
      source: 'auto',
    })
    expect(await evaluate('grep', { pattern: 'foo' }, { mode: 'default' })).toEqual({
      action: 'allow',
      source: 'auto',
    })
    expect(
      await evaluate('read', { path: `${HOME}/.ssh/id_ed25519` }, { mode: 'default' }),
    ).toMatchObject({ action: 'ask', risk: 'risky', sessionGrant: null })
    expect(await evaluate('read', { path: '/etc/hosts' }, { mode: 'default' })).toMatchObject({
      action: 'ask',
      risk: 'safe',
      sessionGrant: null,
    })
    expect(
      await evaluate('write', { path: 'src/a.ts', content: 'hi' }, { mode: 'default' }),
    ).toMatchObject({ action: 'ask', risk: 'safe', sessionGrant: null })
    expect(await evaluate('bash', { command: 'git status' }, { mode: 'default' })).toMatchObject({
      action: 'ask',
      risk: 'safe',
      sessionGrant: null,
    })
  })

  it('enforces accept-edits mode: allows workspace edits while guarding .git, sensitive files, outside writes, and commands', async () => {
    expect(
      await evaluate('write', { path: 'src/a.ts', content: 'ok' }, { mode: 'accept-edits' }),
    ).toEqual({ action: 'allow', source: 'auto' })
    expect(await evaluate('edit', { path: 'src/a.ts' }, { mode: 'accept-edits' })).toEqual({
      action: 'allow',
      source: 'auto',
    })
    expect(
      await evaluate('write', { path: '.git/config', content: 'x' }, { mode: 'accept-edits' }),
    ).toMatchObject({ action: 'ask', risk: 'risky', sessionGrant: null })
    expect(
      await evaluate('write', { path: '.env', content: 'KEY=1' }, { mode: 'accept-edits' }),
    ).toMatchObject({ action: 'ask', risk: 'risky', sessionGrant: null })
    expect(
      await evaluate(
        'write',
        { path: '/other/repo/file.ts', content: 'x' },
        { mode: 'accept-edits' },
      ),
    ).toMatchObject({
      action: 'ask',
      risk: 'risky',
      sessionGrant: { kind: 'write_dir', dir: '/other/repo' },
    })
    expect(
      await evaluate('bash', { command: 'git status' }, { mode: 'accept-edits' }),
    ).toMatchObject({ action: 'ask', risk: 'safe', sessionGrant: null })
  })

  it('enforces auto mode: allows safe commands and workspace edits, blocks destructive/risky actions', async () => {
    expect(await evaluate('read', { path: '/other/lib/types.d.ts' }, { mode: 'auto' })).toEqual({
      action: 'allow',
      source: 'auto',
    })
    expect(await evaluate('write', { path: 'src/a.ts', content: 'ok' }, { mode: 'auto' })).toEqual({
      action: 'allow',
      source: 'auto',
    })
    expect(await evaluate('bash', { command: 'git status' }, { mode: 'auto' })).toEqual({
      action: 'allow',
      source: 'auto',
    })
    expect(await evaluate('bash', { command: 'rm -rf src' }, { mode: 'auto' })).toMatchObject({
      action: 'ask',
      risk: 'destructive',
      sessionGrant: null,
    })
    expect(
      await evaluate('bash', { command: 'git push --force origin main' }, { mode: 'auto' }),
    ).toMatchObject({
      action: 'ask',
      risk: 'destructive',
      sessionGrant: null,
    })
    expect(await evaluate('read', { path: `${HOME}/.ssh/id_rsa` }, { mode: 'auto' })).toMatchObject(
      {
        action: 'ask',
        risk: 'risky',
        sessionGrant: null,
      },
    )
    expect(await evaluate('codemode', { code: 'return 1' }, { mode: 'auto' })).toMatchObject({
      action: 'ask',
      risk: 'risky',
      sessionGrant: null,
    })
    expect(
      await evaluate('mcp__github__create_issue', { title: 'bug' }, { mode: 'auto' }),
    ).toMatchObject({
      action: 'ask',
      risk: 'risky',
      sessionGrant: {
        kind: 'mcp_tool',
        tool: 'mcp__github__create_issue',
        label: 'github/create_issue',
      },
    })
    expect(
      await evaluate('mcp__kettu__delete_artifact', { id: 'a1' }, { mode: 'auto' }),
    ).toMatchObject({
      action: 'ask',
      risk: 'destructive',
      sessionGrant: null,
    })
  })

  it('enforces plan mode: allows non-sensitive reads, asks on sensitive reads, and hard-denies mutations and commands', async () => {
    expect(await evaluate('read', { path: 'src/index.ts' }, { mode: 'plan' })).toEqual({
      action: 'allow',
      source: 'auto',
    })
    expect(await evaluate('read', { path: '/other/lib/types.d.ts' }, { mode: 'plan' })).toEqual({
      action: 'allow',
      source: 'auto',
    })
    expect(await evaluate('grep', { pattern: 'foo' }, { mode: 'plan' })).toEqual({
      action: 'allow',
      source: 'auto',
    })
    expect(await evaluate('read', { path: `${HOME}/.ssh/id_rsa` }, { mode: 'plan' })).toMatchObject(
      {
        action: 'ask',
        risk: 'risky',
        sessionGrant: null,
      },
    )
    expect(
      await evaluate('read', { path: `${HOME}/.pi/agent/auth.json` }, { mode: 'plan' }),
    ).toMatchObject({
      action: 'ask',
      risk: 'risky',
      sessionGrant: null,
    })
    expect(
      await evaluate('write', { path: 'src/a.ts', content: 'x' }, { mode: 'plan' }),
    ).toMatchObject({ action: 'deny' })
    expect(await evaluate('edit', { path: 'src/a.ts' }, { mode: 'plan' })).toMatchObject({
      action: 'deny',
    })
    expect(await evaluate('bash', { command: 'git status' }, { mode: 'plan' })).toMatchObject({
      action: 'deny',
    })
    expect(await evaluate('codemode', { code: 'return 1' }, { mode: 'plan' })).toMatchObject({
      action: 'deny',
    })
    expect(
      await evaluate('mcp__github__create_issue', { title: 'bug' }, { mode: 'plan' }),
    ).toMatchObject({ action: 'deny' })
  })

  it('honors full-access mode immediately across all tool kinds', async () => {
    expect(await evaluate('bash', { command: 'rm -rf /tmp/foo' }, { mode: 'full-access' })).toEqual(
      {
        action: 'allow',
        source: 'full_access',
      },
    )
    expect(await evaluate('mcp__github__create_issue', {}, { mode: 'full-access' })).toEqual({
      action: 'allow',
      source: 'full_access',
    })
  })

  it('applies fine-grained session grants safely without ever bypassing destructive commands', async () => {
    const grants = new PiSessionGrants(PLATFORM)
    grants.add({
      kind: 'mcp_tool',
      tool: 'mcp__github__create_issue',
      label: 'github/create_issue',
    })
    grants.add({ kind: 'write_dir', dir: '/other/repo', displayDir: '/other/repo' })
    grants.add({
      kind: 'command_prefix',
      prefix: ['brew', 'install'],
      display: 'brew install',
    })

    // Without a grant, `brew install` prompts with a fine-grained command_prefix grant.
    expect(await evaluate('bash', { command: 'brew install jq' }, { mode: 'auto' })).toMatchObject({
      action: 'ask',
      risk: 'risky',
      sessionGrant: {
        kind: 'command_prefix',
        prefix: ['brew', 'install'],
        display: 'brew install',
      },
    })
    expect(await evaluate('mcp__github__create_issue', {}, { mode: 'auto', grants })).toEqual({
      action: 'allow',
      source: 'session_grant',
    })
    expect(
      await evaluate(
        'write',
        { path: path.posix.join('/other/repo', 'sub/file.ts'), content: 'x' },
        { mode: 'auto', grants },
      ),
    ).toEqual({ action: 'allow', source: 'session_grant' })
    expect(
      await evaluate('bash', { command: 'brew install jq' }, { mode: 'auto', grants }),
    ).toEqual({ action: 'allow', source: 'session_grant' })
    // A compound command combining an allowed prefix with a destructive command is still blocked.
    expect(
      await evaluate(
        'bash',
        { command: 'brew install jq && rm -rf src' },
        { mode: 'auto', grants },
      ),
    ).toMatchObject({ action: 'ask', risk: 'destructive', sessionGrant: null })
  })

  it('defers all enforced default-mode calls to outer scopes and never synthesizes session grants', async () => {
    expect(
      await evaluate('read', { path: 'src/index.ts' }, { mode: 'default', enforced: true }),
    ).toMatchObject({ action: 'ask', risk: 'safe', sessionGrant: null })
    expect(
      await evaluate('mcp__github__create_issue', {}, { mode: 'auto', enforced: true }),
    ).toMatchObject({ action: 'ask', risk: 'risky', sessionGrant: null })
    expect(
      await evaluate('bash', { command: 'rm -rf tmp' }, { mode: 'full-access', enforced: true }),
    ).toEqual({ action: 'allow', source: 'full_access' })
  })
})
