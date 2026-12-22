import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyPatches, threadFromSnapshot, type ThreadState } from '@shared/thread'
import type { PermissionAnswer, PermissionRequest, SessionTarget } from '../connection'
import { newTurnScope, type MapperContext } from '../session-updates'
import { ZCodeTurnMapper } from './mapper'
import {
  evaluateZCodePreToolUse,
  startZCodePermissionBridge,
  type ZCodePreToolUseInput,
} from './permission-bridge'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-zcode-perm-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

function createTarget(
  onPermission: (req: PermissionRequest) => Promise<PermissionAnswer>,
  options: {
    pluginDeny?: (req: PermissionRequest) => Promise<PermissionAnswer | null>
  } = {},
): { target: SessionTarget; thread: () => ThreadState } {
  let state = threadFromSnapshot({
    session: {
      id: 'sess-1',
      agentId: 'zcode',
      projectPath: '/repo',
      acpSessionId: null,
      status: 'ready',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  const scope = newTurnScope()
  let seq = 0
  const target: SessionTarget = {
    context: (): MapperContext => ({
      thread: state,
      replaying: false,
      cancelling: false,
      scope,
      now: Date.now(),
      nextId: () => `e:${++seq}`,
      sessionIdFor: () => null,
    }),
    apply: (out) => {
      state = applyPatches(state, out.patches)
    },
    requestPermission: onPermission,
    ...(options.pluginDeny
      ? {
          hasPermissionPlugins: () => true,
          checkPermissionPlugin: options.pluginDeny,
        }
      : {}),
    send: () => {},
    startMode: () => null,
  }
  return { target, thread: () => state }
}

function runHookProcess(
  command: string,
  args: readonly string[],
  stdinJson: unknown,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(command, [...args], (error, stdout, stderr) => {
      const code =
        error && typeof (error as { code?: unknown }).code === 'number'
          ? (error as { code: number }).code
          : error
            ? 1
            : 0
      resolve({ code, stdout, stderr })
    })
    child.stdin?.end(JSON.stringify(stdinJson))
  })
}

describe('evaluateZCodePreToolUse', () => {
  it('enforces build-mode single-use allow, session always-allow, deny with note, and autoAllow without forcing yolo', async () => {
    const requests: PermissionRequest[] = []
    const answers: PermissionAnswer[] = [
      { optionId: 'allow' },
      { optionId: 'reject', note: 'Do not run twice' },
      { optionId: 'always' },
    ]
    const { target } = createTarget(async (req) => {
      requests.push(req)
      return answers.shift() ?? 'cancelled'
    })
    const mapper = new ZCodeTurnMapper()
    const alwaysAllowed = new Set<string>()
    const autoAllowed = new Set(['mcp__kettu__list_targets'])
    const serverNames = new Map([
      ['kettu', 'kettu'],
      ['acme_api', 'acme.api'],
    ])
    const makeCtx = () => ({
      target,
      announceTool: (id: string, name: string, rawInput: unknown, ctx: MapperContext) =>
        mapper.announceTool(id, name, rawInput, ctx),
      autoAllowedTools: autoAllowed,
      alwaysAllowedTools: alwaysAllowed,
      serverNames,
      signal: new AbortController().signal,
    })

    // 1. Kettu autoAllow MCP tool runs without prompting in build AND plan modes.
    expect(
      await evaluateZCodePreToolUse(
        {
          toolName: 'mcp__kettu__list_targets',
          toolCallId: 'c1',
          toolInput: {},
          mode: 'build',
          riskLevel: 'medium',
          sideEffectScope: 'network',
        },
        makeCtx(),
      ),
    ).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        permissionDecisionReason: 'Allowed by Kettu session policy',
      },
    })
    expect(
      await evaluateZCodePreToolUse(
        {
          toolName: 'mcp__kettu__list_targets',
          toolCallId: 'c1b',
          toolInput: {},
          mode: 'plan',
          riskLevel: 'medium',
          sideEffectScope: 'network',
        },
        makeCtx(),
      ),
    ).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    })
    expect(requests).toHaveLength(0)

    // 2. Native read-only tool in build mode passes through without prompting.
    expect(
      await evaluateZCodePreToolUse(
        {
          toolName: 'Read',
          toolCallId: 'c2',
          toolInput: { file_path: 'README.md' },
          mode: 'build',
          riskLevel: 'low',
          sideEffectScope: 'none',
        },
        makeCtx(),
      ),
    ).toEqual({})
    expect(requests).toHaveLength(0)

    // 3. Non-autoAllow MCP tool prompts with mcpTool metadata; allow_once is single-use only.
    const firstCall = await evaluateZCodePreToolUse(
      {
        toolName: 'mcp__kettu__start_session',
        toolCallId: 'c3',
        toolInput: { prompt: 'hi' },
        mode: 'build',
        riskLevel: 'medium',
        sideEffectScope: 'network',
      },
      makeCtx(),
    )
    expect(firstCall).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    })
    expect(requests[0]?.mcpTool).toEqual({
      server: 'kettu',
      tool: 'start_session',
      rawInput: { prompt: 'hi' },
    })

    // Second invocation of the same tool prompts again and denies when rejected.
    const secondCall = await evaluateZCodePreToolUse(
      {
        toolName: 'mcp__kettu__start_session',
        toolCallId: 'c4',
        toolInput: { prompt: 'again' },
        mode: 'build',
        riskLevel: 'medium',
        sideEffectScope: 'network',
      },
      makeCtx(),
    )
    expect(secondCall).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Do not run twice',
      },
    })
    expect(requests).toHaveLength(2)

    // 4. Always-allow remembers the tool for subsequent calls in this session.
    const thirdCall = await evaluateZCodePreToolUse(
      {
        toolName: 'mcp__acme_api__create_ticket',
        toolCallId: 'c5',
        toolInput: { title: 'Bug' },
        mode: 'build',
        riskLevel: 'medium',
        sideEffectScope: 'network',
      },
      makeCtx(),
    )
    expect(thirdCall).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    })
    expect(requests[2]?.mcpTool).toEqual({
      server: 'acme.api',
      tool: 'create_ticket',
      rawInput: { title: 'Bug' },
    })
    expect(requests).toHaveLength(3)

    const fourthCall = await evaluateZCodePreToolUse(
      {
        toolName: 'mcp__acme_api__create_ticket',
        toolCallId: 'c6',
        toolInput: { title: 'Second' },
        mode: 'build',
        riskLevel: 'medium',
        sideEffectScope: 'network',
      },
      makeCtx(),
    )
    expect(fourthCall).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    })
    // Did not prompt a second time after session always-allow.
    expect(requests).toHaveLength(3)
  })

  it('respects plan, edit, yolo, destructive risk, and permission plugin denials', async () => {
    const seen: PermissionRequest[] = []
    const { target } = createTarget(
      async (req) => {
        seen.push(req)
        return { optionId: 'allow' }
      },
      {
        pluginDeny: async (req) =>
          req.mcpTool?.tool === 'blocked_by_plugin'
            ? { optionId: 'reject', note: 'Blocked by security plugin' }
            : null,
      },
    )
    const mapper = new ZCodeTurnMapper()
    const makeCtx = () => ({
      target,
      announceTool: (id: string, name: string, rawInput: unknown, ctx: MapperContext) =>
        mapper.announceTool(id, name, rawInput, ctx),
      autoAllowedTools: new Set(['mcp__kettu__blocked_by_plugin']),
      alwaysAllowedTools: new Set<string>(),
      serverNames: new Map([['kettu', 'kettu']]),
      signal: new AbortController().signal,
    })

    // Plugin precheck can deny even an autoAllow tool.
    expect(
      await evaluateZCodePreToolUse(
        {
          toolName: 'mcp__kettu__blocked_by_plugin',
          toolCallId: 'p1',
          toolInput: {},
          mode: 'build',
        },
        makeCtx(),
      ),
    ).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Blocked by security plugin',
      },
    })

    // In edit mode, Edit passes through; Bash prompts.
    expect(
      await evaluateZCodePreToolUse(
        {
          toolName: 'Edit',
          toolCallId: 'p2',
          toolInput: { file_path: 'a.ts' },
          mode: 'edit',
          riskLevel: 'medium',
          sideEffectScope: 'workspace',
        },
        makeCtx(),
      ),
    ).toEqual({})
    expect(seen).toHaveLength(0)

    // In plan mode, built-in tools pass through to ZCode's native plan policy; MCP prompts without allow_always.
    expect(
      await evaluateZCodePreToolUse(
        {
          toolName: 'Write',
          toolCallId: 'p3',
          toolInput: { file_path: 'a.ts' },
          mode: 'plan',
          riskLevel: 'medium',
          sideEffectScope: 'workspace',
        },
        makeCtx(),
      ),
    ).toEqual({})
    await evaluateZCodePreToolUse(
      {
        toolName: 'mcp__kettu__remember',
        toolCallId: 'p4',
        toolInput: {},
        mode: 'plan',
        riskLevel: 'medium',
        sideEffectScope: 'network',
      },
      makeCtx(),
    )
    expect(seen.at(-1)?.options.some((o) => o.kind === 'allow_always')).toBe(false)

    // Critical risk tools omit allow_always and mark risk as destructive.
    await evaluateZCodePreToolUse(
      {
        toolName: 'Bash',
        toolCallId: 'p5',
        toolInput: { command: 'rm -rf /tmp/x' },
        mode: 'build',
        riskLevel: 'critical',
        sideEffectScope: 'workspace',
      },
      makeCtx(),
    )
    expect(seen.at(-1)?.risk).toBe('destructive')
    expect(seen.at(-1)?.options.some((o) => o.kind === 'allow_always')).toBe(false)

    // Yolo mode passes through cleanly.
    expect(
      await evaluateZCodePreToolUse(
        {
          toolName: 'Bash',
          toolCallId: 'p6',
          toolInput: { command: 'echo ok' },
          mode: 'yolo',
          riskLevel: 'medium',
          sideEffectScope: 'workspace',
        },
        makeCtx(),
      ),
    ).toEqual({})
  })

  it('enforces workflow stepAllowedPaths across yolo, guarded, edit, and build modes (#8166, #8168)', async () => {
    const repo = await makeTempDir()
    await mkdir(path.join(repo, 'docs'), { recursive: true })
    await mkdir(path.join(repo, 'src'), { recursive: true })
    await writeFile(path.join(repo, 'docs', 'readme.md'), '# docs\n')
    await writeFile(path.join(repo, 'src', 'outside.ts'), 'export const x = 1\n')
    let hasSymlink = false
    try {
      await symlink(path.join(repo, 'src', 'outside.ts'), path.join(repo, 'docs', 'escape.ts'))
      hasSymlink = true
    } catch {
      // Symlinks may be unavailable in restricted environments.
    }

    const seen: PermissionRequest[] = []
    const answers: PermissionAnswer[] = []
    const { target } = createTarget(async (req) => {
      seen.push(req)
      return answers.shift() ?? { optionId: 'reject', note: 'Outside allowed_paths' }
    })
    const mapper = new ZCodeTurnMapper()
    const alwaysAllowed = new Set<string>()
    const makeScopedCtx = (overrides?: Partial<Parameters<typeof evaluateZCodePreToolUse>[1]>) => ({
      target,
      announceTool: (id: string, name: string, rawInput: unknown, ctx: MapperContext) =>
        mapper.announceTool(id, name, rawInput, ctx),
      autoAllowedTools: new Set<string>(),
      alwaysAllowedTools: alwaysAllowed,
      serverNames: new Map<string, string>(),
      stepAllowedPaths: ['docs/'],
      cwd: repo,
      platform: (process.platform === 'win32'
        ? 'win32'
        : process.platform === 'linux'
          ? 'linux'
          : 'darwin') as 'win32' | 'linux' | 'darwin',
      signal: new AbortController().signal,
      ...overrides,
    })

    // 1. yolo, guarded, and edit modes pass in-scope edits through natively without prompting.
    for (const mode of ['yolo', 'guarded', 'edit'] as const) {
      expect(
        await evaluateZCodePreToolUse(
          {
            toolName: 'Edit',
            toolCallId: `in-edit-${mode}`,
            toolInput: { file_path: 'docs/readme.md' },
            mode,
            riskLevel: 'medium',
            sideEffectScope: 'workspace',
          },
          makeScopedCtx(),
        ),
      ).toEqual({})
      expect(
        await evaluateZCodePreToolUse(
          {
            toolName: 'Write',
            toolCallId: `in-write-${mode}`,
            toolInput: { file_path: path.join(repo, 'docs', 'new.md'), content: 'ok' },
            mode,
            riskLevel: 'medium',
            sideEffectScope: 'workspace',
          },
          makeScopedCtx(),
        ),
      ).toEqual({})
      expect(
        await evaluateZCodePreToolUse(
          {
            toolName: 'ApplyPatch',
            toolCallId: `in-patch-${mode}`,
            toolInput: {
              patch:
                '*** Begin Patch\n*** Update File: docs/readme.md\n@@\n-# docs\n+# updated\n*** End Patch',
            },
            mode,
            riskLevel: 'medium',
            sideEffectScope: 'workspace',
          },
          makeScopedCtx(),
        ),
      ).toEqual({})
    }
    // Non-file-mutating Bash in yolo mode stays unaffected.
    expect(
      await evaluateZCodePreToolUse(
        {
          toolName: 'Bash',
          toolCallId: 'yolo-bash',
          toolInput: { command: 'echo ok' },
          mode: 'yolo',
          riskLevel: 'medium',
          sideEffectScope: 'workspace',
        },
        makeScopedCtx(),
      ),
    ).toEqual({})
    expect(seen).toHaveLength(0)

    // 2. Out-of-scope Edit / Write / ApplyPatch / DeleteFile / MoveFile in yolo, guarded, and edit
    //    must route through target.requestPermission without allow_always and honor deny/allow.
    for (const mode of ['yolo', 'guarded', 'edit'] as const) {
      for (const [toolName, toolInput] of [
        ['Edit', { file_path: 'src/outside.ts' }],
        ['Write', { file_path: path.join(repo, 'src', 'outside.ts'), content: 'bad' }],
        [
          'ApplyPatch',
          {
            patch:
              '*** Begin Patch\n*** Update File: docs/readme.md\n*** Move to: src/outside.ts\n@@\n-# docs\n+# moved\n*** End Patch',
          },
        ],
        ['DeleteFile', { file_path: 'src/outside.ts' }],
        ['MoveFile', { source: 'docs/readme.md', destination: 'src/outside.ts' }],
      ] as const) {
        const before = seen.length
        const denied = await evaluateZCodePreToolUse(
          {
            toolName,
            toolCallId: `out-${mode}-${toolName}`,
            toolInput,
            mode,
            riskLevel: 'medium',
            sideEffectScope: 'workspace',
          },
          makeScopedCtx(),
        )
        expect(seen).toHaveLength(before + 1)
        expect(seen.at(-1)!.options.some((o) => o.kind === 'allow_always')).toBe(false)
        expect(denied).toEqual({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: 'Outside allowed_paths',
          },
        })
      }
    }

    // Explicit manual approval allows once without adding to alwaysAllowedTools.
    answers.push({ optionId: 'allow' })
    expect(
      await evaluateZCodePreToolUse(
        {
          toolName: 'Edit',
          toolCallId: 'out-allow-once',
          toolInput: { file_path: 'src/outside.ts' },
          mode: 'yolo',
        },
        makeScopedCtx(),
      ),
    ).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        permissionDecisionReason: 'Allowed once by user',
      },
    })
    expect(alwaysAllowed.has('Edit')).toBe(false)

    // 3. Empty/unparseable locations and symlink escapes fail closed in yolo and edit modes.
    for (const [toolName, toolInput, mode] of [
      ['Edit', {}, 'yolo'],
      ['ApplyPatch', { patch: 'unparseable payload' }, 'edit'],
      ...(hasSymlink ? ([['Edit', { file_path: 'docs/escape.ts' }, 'yolo']] as const) : []),
    ] as const) {
      const before = seen.length
      const res = await evaluateZCodePreToolUse(
        {
          toolName,
          toolCallId: `fail-closed-${toolName}-${mode}`,
          toolInput,
          mode,
        },
        makeScopedCtx(),
      )
      expect(seen).toHaveLength(before + 1)
      expect(res).toMatchObject({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
      })
    }

    // 4. Session always-allow remembered on an in-scope build Edit never bypasses out-of-scope edits.
    answers.push({ optionId: 'always' })
    expect(
      await evaluateZCodePreToolUse(
        {
          toolName: 'Edit',
          toolCallId: 'build-in-always',
          toolInput: { file_path: 'docs/readme.md' },
          mode: 'build',
        },
        makeScopedCtx(),
      ),
    ).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    })
    expect(alwaysAllowed.has('Edit')).toBe(true)
    const beforeBuildIn2 = seen.length
    expect(
      await evaluateZCodePreToolUse(
        {
          toolName: 'Edit',
          toolCallId: 'build-in-2',
          toolInput: { file_path: 'docs/other.md' },
          mode: 'build',
        },
        makeScopedCtx(),
      ),
    ).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    })
    expect(seen).toHaveLength(beforeBuildIn2)
    const beforeBuildOut = seen.length
    expect(
      await evaluateZCodePreToolUse(
        {
          toolName: 'Edit',
          toolCallId: 'build-out-after-always',
          toolInput: { file_path: 'src/outside.ts' },
          mode: 'build',
        },
        makeScopedCtx(),
      ),
    ).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    })
    expect(seen).toHaveLength(beforeBuildOut + 1)

    // 5. Missing target or aborted signal fails closed with deny (never {}) for out-of-scope edits.
    expect(
      await evaluateZCodePreToolUse(
        {
          toolName: 'Edit',
          toolCallId: 'no-target-out',
          toolInput: { file_path: 'src/outside.ts' },
          mode: 'yolo',
        },
        makeScopedCtx({ target: null }),
      ),
    ).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    })
    const aborted = new AbortController()
    aborted.abort()
    expect(
      await evaluateZCodePreToolUse(
        {
          toolName: 'Edit',
          toolCallId: 'aborted-out',
          toolInput: { file_path: 'src/outside.ts' },
          mode: 'edit',
        },
        makeScopedCtx({ signal: aborted.signal }),
      ),
    ).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    })
  })
})

describe('startZCodePermissionBridge', () => {
  it('authenticates loopback requests, executes the generated hook script, and closes cleanly', async () => {
    const dir = await makeTempDir()
    const received: ZCodePreToolUseInput[] = []
    const bridge = await startZCodePermissionBridge(async (input) => {
      received.push(input)
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: input.toolName === 'mcp__kettu__start_session' ? 'allow' : 'deny',
          permissionDecisionReason: 'Verified by test bridge',
        },
      }
    })

    try {
      // Unauthenticated and wrong-method/path requests are rejected.
      const unauth = await fetch(bridge.url, { method: 'POST', body: '{}' })
      expect(unauth.status).toBe(401)
      const wrongToken = await fetch(bridge.url, {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong-token' },
        body: '{}',
      })
      expect(wrongToken.status).toBe(401)
      const wrongMethod = await fetch(bridge.url, { method: 'GET' })
      expect(wrongMethod.status).toBe(405)

      // Plain Node runtime installs direct process hook and runs end-to-end.
      const hookSpec = await bridge.installHook({
        nodeRuntime: { command: process.execPath, env: {} },
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
        writePrivateFile: async (rel, content) => {
          const target = path.join(dir, rel)
          await writeFile(target, content, { encoding: 'utf8', mode: 0o600 })
          return target
        },
      })
      expect(hookSpec.command).toBe(process.execPath)
      const result = await runHookProcess(hookSpec.command, hookSpec.args ?? [], {
        hookEventName: 'PreToolUse',
        mode: 'build',
        toolName: 'mcp__kettu__start_session',
        toolCallId: 'call-live-1',
        toolInput: { prompt: 'hello' },
        riskLevel: 'medium',
        sideEffectScope: 'network',
      })
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          permissionDecisionReason: 'Verified by test bridge',
        },
      })
      expect(received).toHaveLength(1)

      // Electron NodeRuntime wraps ELECTRON_RUN_AS_NODE=1 via /usr/bin/env on POSIX and .cmd on Windows.
      const posixSpec = await bridge.installHook({
        nodeRuntime: {
          command: '/Applications/Kettu.app/Contents/MacOS/Kettu',
          env: { ELECTRON_RUN_AS_NODE: '1' },
        },
        platform: 'darwin',
        writePrivateFile: async (rel, content) => {
          const target = path.join(dir, `posix-${rel}`)
          await writeFile(target, content, 'utf8')
          return target
        },
      })
      expect(posixSpec.command).toBe('/usr/bin/env')
      expect(posixSpec.args).toContain('ELECTRON_RUN_AS_NODE=1')

      const winSpec = await bridge.installHook({
        nodeRuntime: {
          command: 'C:\\Program Files\\100% Kettu\\Kettu.exe',
          env: { ELECTRON_RUN_AS_NODE: '1' },
        },
        platform: 'win32',
        comspec: 'C:\\Windows\\System32\\cmd.exe',
        writePrivateFile: async (rel, content) => {
          const target = path.join(dir, `win-${rel}`)
          await writeFile(target, content, 'utf8')
          return target
        },
      })
      expect(winSpec.command).toBe('C:\\Windows\\System32\\cmd.exe')
      expect(winSpec.args?.slice(0, 2)).toEqual(['/d', '/c'])
      const cmdContent = await readFile(winSpec.args![2]!, 'utf8')
      expect(cmdContent).toContain('set "ELECTRON_RUN_AS_NODE=1"')
      expect(cmdContent).toContain('"C:\\Program Files\\100%% Kettu\\Kettu.exe"')
    } finally {
      await bridge.close()
    }

    await expect(fetch(bridge.url, { method: 'POST', body: '{}' })).rejects.toThrow()
  })
})
