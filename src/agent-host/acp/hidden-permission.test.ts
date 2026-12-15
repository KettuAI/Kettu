// 隐藏收集会话（侧聊 / collectors）只读权限判定策略的单元测试。

import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { parseAgyRule } from './agy-auto-policy'
import { withAgyMcpOrigin } from './agy-tools'
import {
  describeHiddenDeniedTool,
  hiddenPermissionRecoveryPrompt,
  isSafeHiddenReadOnlyTool,
  resolveHiddenPermission,
  type HiddenPermissionContext,
  type HiddenPermissionOption,
} from './hidden-permission'

const CWD = '/Users/dev/project'
const HOME = '/Users/dev'

const OPTIONS: readonly HiddenPermissionOption[] = [
  { optionId: 'allow', kind: 'allow_once' },
  { optionId: 'deny', kind: 'reject_once' },
]

const AGY_CTX: HiddenPermissionContext = {
  cwd: CWD,
  agy: true,
  platform: 'darwin',
  homeDir: HOME,
}

const GENERIC_CTX: HiddenPermissionContext = {
  cwd: CWD,
  agy: false,
  platform: 'darwin',
  homeDir: HOME,
}

describe('hidden-permission 只读权限策略', () => {
  it('对安全只读类工具返回 allow_once（含标准 ACP kind 与 agy 专用只读工具名）', () => {
    const cases = [
      { kind: 'read', locations: [{ path: `${CWD}/src/app.ts` }] },
      { kind: 'search', rawInput: { path: `${CWD}/src` } },
      { kind: 'think' },
      { kind: 'fetch', rawInput: { url: 'https://docs.example.com/guide' } },
      {
        kind: 'read',
        name: 'read_file',
        rawInput: { Path: `${CWD}/README.md` },
      },
      {
        kind: 'other',
        name: 'list_dir',
        rawInput: { DirectoryPath: `${CWD}/src` },
      },
      {
        kind: 'other',
        name: 'grep_search',
        rawInput: { SearchPath: `${CWD}/src` },
      },
      {
        kind: 'other',
        name: 'find_by_name',
        rawInput: { SearchDirectory: `${CWD}` },
      },
      {
        kind: 'other',
        name: 'view_file',
        rawInput: { AbsolutePath: `${CWD}/package.json` },
      },
      {
        kind: 'other',
        name: 'search_web',
        rawInput: { query: 'vitest docs' },
      },
      {
        kind: 'other',
        name: 'read_url_content',
        rawInput: { Url: 'https://example.com/spec' },
      },
    ]

    for (const toolCall of cases) {
      expect(isSafeHiddenReadOnlyTool(toolCall, AGY_CTX)).toBe(true)
      expect(resolveHiddenPermission(toolCall, OPTIONS, AGY_CTX)).toEqual({
        decision: 'allow_once',
        response: { outcome: { outcome: 'selected', optionId: 'allow' } },
      })
    }

    // 非 agy 通用 ACP agent：仅标准 read/search/think/fetch 放行，other 保守拒绝。
    expect(
      resolveHiddenPermission(
        { kind: 'read', locations: [{ path: `${CWD}/src/index.ts` }] },
        OPTIONS,
        GENERIC_CTX,
      ),
    ).toEqual({
      decision: 'allow_once',
      response: { outcome: { outcome: 'selected', optionId: 'allow' } },
    })
    expect(
      resolveHiddenPermission(
        { kind: 'other', name: 'read_file', rawInput: { Path: `${CWD}/README.md` } },
        OPTIONS,
        GENERIC_CTX,
      ),
    ).toEqual({
      decision: 'reject_once',
      response: { outcome: { outcome: 'selected', optionId: 'deny' } },
    })
  })

  it('对写/修改/删除/执行/切换模式/交互与 MCP 工具返回 reject_once 而非 cancelled', () => {
    const blocked = [
      null,
      undefined,
      { kind: 'edit', name: 'edit_file', rawInput: { Path: `${CWD}/src/app.ts` } },
      { kind: 'delete', name: 'delete_file', rawInput: { Path: `${CWD}/tmp.txt` } },
      { kind: 'move', locations: [{ path: `${CWD}/a.ts` }] },
      { kind: 'execute', name: 'run_command', rawInput: { CommandLine: 'git status' } },
      { kind: 'switch_mode' },
      // 防止 kind 伪装成 read 但工具名或入参为写/执行/MCP 调用。
      { kind: 'read', name: 'edit_file', rawInput: { Path: `${CWD}/a.ts` } },
      { kind: 'read', name: 'write_file', rawInput: { Path: `${CWD}/a.ts` } },
      { kind: 'read', name: 'run_command', rawInput: { CommandLine: 'ls' } },
      { kind: 'read', rawInput: { CommandLine: 'pwd' } },
      { kind: 'read', rawInput: { Target: 'a', Replacement: 'b' } },
      { kind: 'read', rawInput: { CodeContent: 'x' } },
      {
        kind: 'read',
        name: 'call_mcp_tool',
        rawInput: { ServerName: 'kettu', ToolName: 'remember' },
      },
      { kind: 'read', rawInput: { serverName: 'github', toolName: 'get_issue' } },
      { kind: 'other', name: 'mcp_kettu_list_sessions', rawInput: {} },
      { kind: 'read', name: 'mcp_github_get_issue', rawInput: {} },
      withAgyMcpOrigin(
        { toolCallId: 'tc-mcp', kind: 'read', title: 'Run tool' },
        { server: 'kettu', tool: 'list_sessions' },
      ),
      { kind: 'other', name: 'ask_question', rawInput: {} },
      { kind: 'other', name: 'invoke_subagent', rawInput: {} },
      { kind: 'other', name: 'swarm', rawInput: {} },
      { kind: 'other', name: 'unknown_tool', rawInput: {} },
    ]

    for (const toolCall of blocked) {
      expect(isSafeHiddenReadOnlyTool(toolCall, AGY_CTX)).toBe(false)
      expect(resolveHiddenPermission(toolCall, OPTIONS, AGY_CTX)).toEqual({
        decision: 'reject_once',
        response: { outcome: { outcome: 'selected', optionId: 'deny' } },
      })
    }
  })

  it('拦截敏感路径读取、非公开或云元数据 URL 以及命中用户 permissions.ask 的只读请求', () => {
    const blockedReads = [
      { kind: 'read', name: 'read_file', rawInput: { Path: `${HOME}/.ssh/id_rsa` } },
      { kind: 'read', locations: [{ path: `${HOME}/.aws/credentials` }] },
      { kind: 'search', rawInput: { file_path: `${HOME}/other-repo/.env` } },
      { kind: 'read', rawInput: { paths: [`${CWD}/src/a.ts`, `${HOME}/.gnupg/secring.gpg`] } },
      { kind: 'fetch', name: 'read_url', rawInput: { Url: 'file:///etc/passwd' } },
      {
        kind: 'fetch',
        name: 'read_url',
        rawInput: { Url: 'http://169.254.169.254/latest/meta-data/' },
      },
      { kind: 'fetch', rawInput: { url: 'not-a-valid-url' } },
      { kind: 'fetch', rawInput: { url: 123 } },
    ]

    for (const toolCall of blockedReads) {
      expect(resolveHiddenPermission(toolCall, OPTIONS, AGY_CTX)).toEqual({
        decision: 'reject_once',
        response: { outcome: { outcome: 'selected', optionId: 'deny' } },
      })
    }

    // 命中用户在 agy settings.json 中配置的 permissions.ask 规则时绝不静默放行。
    const withRules: HiddenPermissionContext = {
      ...AGY_CTX,
      userAskRules: [
        parseAgyRule('read_file(secrets/)')!,
        parseAgyRule('read_url(internal.corp)')!,
      ],
    }
    expect(
      resolveHiddenPermission(
        { kind: 'read', name: 'read_file', rawInput: { Path: `${CWD}/secrets/token.txt` } },
        OPTIONS,
        withRules,
      ).decision,
    ).toBe('reject_once')
    expect(
      resolveHiddenPermission(
        { kind: 'fetch', name: 'read_url', rawInput: { Url: 'https://api.internal.corp/info' } },
        OPTIONS,
        withRules,
      ).decision,
    ).toBe('reject_once')
    expect(
      resolveHiddenPermission(
        { kind: 'read', name: 'read_file', rawInput: { Path: `${CWD}/src/index.ts` } },
        OPTIONS,
        withRules,
      ).decision,
    ).toBe('allow_once')
  })

  it('绝不选择 allow_always 或 reject_always；缺失对应单次选项时安全降级', () => {
    const readCall = { kind: 'read', locations: [{ path: `${CWD}/README.md` }] }

    // 只有 allow_always + reject_once：不选 allow_always，降级走 reject_once。
    expect(
      resolveHiddenPermission(
        readCall,
        [
          { optionId: 'always', kind: 'allow_always' },
          { optionId: 'deny', kind: 'reject_once' },
        ],
        AGY_CTX,
      ),
    ).toEqual({
      decision: 'reject_once',
      response: { outcome: { outcome: 'selected', optionId: 'deny' } },
    })

    // 只有 allow_once + reject_always，对写操作不选 reject_always，最终回退 cancelled。
    expect(
      resolveHiddenPermission(
        { kind: 'edit', name: 'edit_file', rawInput: { Path: `${CWD}/a.ts` } },
        [
          { optionId: 'allow', kind: 'allow_once' },
          { optionId: 'never', kind: 'reject_always' },
        ],
        AGY_CTX,
      ),
    ).toEqual({
      decision: 'cancelled',
      response: { outcome: { outcome: 'cancelled' } },
    })
  })

  it('extracts safe denied tool labels and builds plain-text recovery prompts (#5722)', () => {
    expect(
      describeHiddenDeniedTool({
        name: 'run_command',
        kind: 'execute',
        rawInput: { CommandLine: 'curl https://secret.internal/token' },
      }),
    ).toBe('run_command')
    expect(describeHiddenDeniedTool({ kind: 'execute' })).toBe('execute')
    expect(describeHiddenDeniedTool(null, 'command')).toBe('command')
    expect(describeHiddenDeniedTool(null, '  ')).toBeNull()

    const withTools = hiddenPermissionRecoveryPrompt([
      'run_command',
      'call_mcp_tool',
      'run_command',
    ])
    expect(withTools).toContain('run_command, call_mcp_tool')
    expect(withTools).toContain('Do not call any tools on this turn.')
    expect(withTools).toContain('main conversation')

    const generic = hiddenPermissionRecoveryPrompt([])
    expect(generic).toContain('Your previous tool request was denied')
    expect(generic).toContain('Do not call any tools on this turn.')
  })

  describe('symlink canonicalization (#6226)', () => {
    const dirs: string[] = []
    afterEach(async () => {
      await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
    })

    it('rejects symlinks to sensitive files or ask-rule directories, fails closed on dangling/loop symlinks, and allows valid workspace reads', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-hidden-symlink-'))
      dirs.push(root)
      const cwd = path.join(root, 'workspace')
      const home = path.join(root, 'home')
      const otherRepo = path.join(root, 'other-repo')

      await Promise.all([
        mkdir(path.join(cwd, 'src'), { recursive: true }),
        mkdir(path.join(cwd, 'secrets'), { recursive: true }),
        mkdir(path.join(home, '.ssh'), { recursive: true }),
        mkdir(otherRepo, { recursive: true }),
      ])
      await Promise.all([
        writeFile(path.join(cwd, 'src', 'index.ts'), 'export const ok = true\n'),
        writeFile(path.join(cwd, 'secrets', 'token.txt'), 'secret\n'),
        writeFile(path.join(home, '.ssh', 'id_rsa'), 'PRIVATE KEY\n'),
        writeFile(path.join(otherRepo, '.env'), 'SECRET=1\n'),
      ])
      await Promise.all([
        symlink(path.join(home, '.ssh', 'id_rsa'), path.join(cwd, 'notes.txt')),
        symlink(path.join(otherRepo, '.env'), path.join(cwd, 'env-link.txt')),
        symlink(path.join(cwd, 'secrets', 'token.txt'), path.join(cwd, 'alias.txt')),
        symlink(path.join(home, '.ssh', 'missing_key'), path.join(cwd, 'dangling.txt')),
        symlink(path.join(cwd, 'loop-b'), path.join(cwd, 'loop-a')),
        symlink(path.join(cwd, 'loop-a'), path.join(cwd, 'loop-b')),
      ])

      const ctx: HiddenPermissionContext = {
        cwd,
        agy: true,
        platform: process.platform as Platform,
        homeDir: home,
        userAskRules: [parseAgyRule('read_file(secrets/)')!],
      }

      // Symlinks targeting sensitive credentials, outside .env, or user ask-rule directories are rejected.
      for (const linkName of ['notes.txt', 'env-link.txt', 'alias.txt', 'dangling.txt', 'loop-a']) {
        const toolCall = {
          kind: 'read',
          name: 'read_file',
          rawInput: { Path: path.join(cwd, linkName) },
        }
        expect(isSafeHiddenReadOnlyTool(toolCall, ctx), `expected ${linkName} to be denied`).toBe(
          false,
        )
        expect(resolveHiddenPermission(toolCall, OPTIONS, ctx)).toEqual({
          decision: 'reject_once',
          response: { outcome: { outcome: 'selected', optionId: 'deny' } },
        })
      }

      // When reject_once is absent, unresolvable/sensitive symlinks cancel instead of allowing.
      expect(
        resolveHiddenPermission(
          { kind: 'read', name: 'read_file', rawInput: { Path: path.join(cwd, 'notes.txt') } },
          [{ optionId: 'allow', kind: 'allow_once' }],
          ctx,
        ),
      ).toEqual({
        decision: 'cancelled',
        response: { outcome: { outcome: 'cancelled' } },
      })

      // Relative path with null cwd fails closed.
      expect(
        isSafeHiddenReadOnlyTool(
          { kind: 'read', name: 'read_file', rawInput: { Path: 'notes.txt' } },
          { ...ctx, cwd: null },
        ),
      ).toBe(false)

      // Valid workspace existing file and non-existent path under existing workspace ancestor stay allowed.
      for (const safePath of [
        path.join(cwd, 'src', 'index.ts'),
        path.join(cwd, 'src', 'missing.ts'),
      ]) {
        const toolCall = { kind: 'read', name: 'read_file', rawInput: { Path: safePath } }
        expect(isSafeHiddenReadOnlyTool(toolCall, ctx)).toBe(true)
        expect(resolveHiddenPermission(toolCall, OPTIONS, ctx)).toEqual({
          decision: 'allow_once',
          response: { outcome: { outcome: 'selected', optionId: 'allow' } },
        })
      }
    })
  })
})
