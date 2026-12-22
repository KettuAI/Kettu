// Loopback PreToolUse permission bridge for ZCode CLI sessions.
// ZCode `--prompt` headless mode defaults its internal permission broker to immediate deny, so
// non-yolo modes (`build`, `edit`, `plan`) cannot prompt for tool approval on their own. ZCode's
// `PreToolUse` hook runs before static permission enforcement and can upgrade `ask` decisions to
// `allow` (or `deny` them). This module runs a per-session loopback HTTP endpoint protected by a
// random Bearer token and forwards approval-requiring tool calls into Kettu's `SessionTarget`
// permission pipeline (supporting single-use allow, session always-allow, Bot MCP grants and
// plugin permission prechecks) without ever forcing `yolo` mode.

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { NodeRuntime } from '@shared/host-control'
import type { Platform } from '@shared/platform'
import { optionAnswer, type PermissionRequest, type SessionTarget } from '../connection'
import { t } from '../i18n'
import { isFileMutationToolKind, isOutsideStepAllowedPaths } from '../routines/scope'
import type { MapperContext, MapperOutput } from '../session-updates'
import { literalPercents } from '../windows-batch'
import { extractZCodeToolLocations, zcodeToolKind } from './mapper'
import { parseZCodeMcpToolName, type ZCodePermissionHookSpec } from './mcp-config'

const PERMISSION_PATH = '/permission'
const MAX_BODY_BYTES = 256 * 1024
const DEFAULT_HOOK_TIMEOUT_MS = 3_600_000

const OPTION = {
  allow: 'allow',
  always: 'always',
  reject: 'reject',
} as const

const EDIT_MODE_NATIVE_TOOLS = new Set(['Edit', 'Write', 'ApplyPatch'])
const NATIVE_PASSTHROUGH_TOOLS = new Set([
  'AskUserQuestion',
  'ExitPlanMode',
  'CreateWorkflow',
  'AmendWorkflow',
  'FillWorkflowHole',
])

export interface ZCodePreToolUseInput {
  toolName: string
  toolCallId: string
  toolInput: unknown
  mode: string
  riskLevel?: string
  sideEffectScope?: string
  cwd?: string
}

export interface ZCodePreToolUseOutput {
  hookSpecificOutput?: {
    hookEventName: 'PreToolUse'
    permissionDecision: 'allow' | 'deny'
    permissionDecisionReason?: string
  }
}

export interface ZCodePreToolUseContext {
  target: SessionTarget | null
  /** Announce or update the tool entry in the active turn mapper before prompting. */
  announceTool: (
    toolCallId: string,
    toolName: string,
    rawInput: unknown,
    ctx: MapperContext,
  ) => { toolEntryId: string; output: MapperOutput } | null
  autoAllowedTools: ReadonlySet<string>
  alwaysAllowedTools: Set<string>
  /** Maps sanitized ZCode MCP server names back to original server names. */
  serverNames: ReadonlyMap<string, string>
  /** Active workflow step `options.allowed_paths` allowlist, when set on the session. */
  stepAllowedPaths?: readonly string[]
  /** Authoritative session working directory used to canonicalize `stepAllowedPaths`. */
  cwd?: string
  /** Host platform used to canonicalize paths for `stepAllowedPaths`. */
  platform?: Platform
  signal: AbortSignal
}

export interface ZCodePermissionBridge {
  readonly port: number
  readonly url: string
  readonly token: string
  installHook(input: {
    nodeRuntime: NodeRuntime
    platform: Platform
    comspec?: string
    writePrivateFile: (relativePath: string, content: string, mode?: number) => Promise<string>
  }): Promise<ZCodePermissionHookSpec>
  close(): Promise<void>
}

function allowOutput(reason: string): ZCodePreToolUseOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: reason,
    },
  }
}

function denyOutput(reason: string): ZCodePreToolUseOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Parses ZCode's `PreToolUse` hook stdin payload (supports both camelCase and snake_case aliases). */
export function parseZCodePreToolUseInput(raw: unknown): ZCodePreToolUseInput | null {
  if (!isRecord(raw)) return null
  const toolName = str(raw.toolName) ?? str(raw.tool_name)
  if (!toolName) return null
  const toolCallId = str(raw.toolCallId) ?? str(raw.tool_use_id) ?? `zcode-hook-${randomUUID()}`
  const mode = str(raw.mode) ?? str(raw.permission_mode) ?? 'build'
  const toolInput = 'toolInput' in raw ? raw.toolInput : raw.tool_input
  return {
    toolName,
    toolCallId,
    toolInput,
    mode,
    ...(str(raw.riskLevel) ? { riskLevel: str(raw.riskLevel) } : {}),
    ...(str(raw.sideEffectScope) ? { sideEffectScope: str(raw.sideEffectScope) } : {}),
    ...(str(raw.cwd) ? { cwd: str(raw.cwd) } : {}),
  }
}

function isNativeAutoAllowed(input: ZCodePreToolUseInput, mode: string): boolean {
  if (NATIVE_PASSTHROUGH_TOOLS.has(input.toolName)) return true
  if (mode === 'edit' && EDIT_MODE_NATIVE_TOOLS.has(input.toolName)) return true
  if (
    input.toolName !== 'WebFetch' &&
    input.riskLevel === 'low' &&
    (input.sideEffectScope === 'none' || input.sideEffectScope === 'session')
  ) {
    return true
  }
  return false
}

function mapRiskLevel(riskLevel: string | undefined): PermissionRequest['risk'] {
  if (riskLevel === 'critical') return 'destructive'
  if (riskLevel === 'high') return 'risky'
  return undefined
}

function safeTokenEquals(actual: string, expected: string): boolean {
  const actualBuf = Buffer.from(actual, 'utf8')
  const expectedBuf = Buffer.from(expected, 'utf8')
  if (actualBuf.length !== expectedBuf.length) return false
  return timingSafeEqual(actualBuf, expectedBuf)
}

/**
 * Evaluates a ZCode `PreToolUse` callback against Kettu's permission flow without forcing `yolo`.
 * - Preserves ZCode's native `yolo`, `guarded`, `plan` (non-MCP), and read-only `build`/`edit` rules.
 * - Auto-allows Kettu `autoAllow` MCP tools (including in `plan` mode) subject to plugin prechecks.
 * - Routes approval-requiring tools (including non-`autoAllow` MCP tools and mutating `build` tools)
 *   through `target.requestPermission` with `mcpTool` provenance for Bot grants and single-use approvals.
 */
export async function evaluateZCodePreToolUse(
  input: ZCodePreToolUseInput,
  ctx: ZCodePreToolUseContext,
): Promise<ZCodePreToolUseOutput> {
  const { target, signal } = ctx
  const hasStepAllowedPaths = Boolean(ctx.stepAllowedPaths && ctx.stepAllowedPaths.length > 0)
  const toolKind = zcodeToolKind(input.toolName)
  const blockedByStepPaths =
    hasStepAllowedPaths &&
    isFileMutationToolKind(toolKind) &&
    isOutsideStepAllowedPaths({
      allowedPaths: ctx.stepAllowedPaths,
      projectPath: ctx.cwd ?? input.cwd ?? '',
      toolKind,
      locations: extractZCodeToolLocations(input.toolName, input.toolInput),
      platform: ctx.platform ?? (process.platform as Platform),
    })

  if (signal.aborted) {
    return blockedByStepPaths ? denyOutput('Turn cancelled') : {}
  }
  if (!target) {
    return blockedByStepPaths ? denyOutput('Permission denied outside workflow allowed_paths') : {}
  }

  const mcpOrigin = parseZCodeMcpToolName(input.toolName, ctx.serverNames)
  const risk = mapRiskLevel(input.riskLevel)
  const mode = input.mode

  const buildRequest = (allowAlways: boolean): PermissionRequest | null => {
    const announced = ctx.announceTool(
      input.toolCallId,
      input.toolName,
      input.toolInput,
      target.context(),
    )
    if (!announced) return null
    const options: PermissionRequest['options'] = allowAlways
      ? [
          { id: OPTION.allow, name: t('permission.allowOnce'), kind: 'allow_once' },
          { id: OPTION.always, name: t('zcode.permission.allowAlways'), kind: 'allow_always' },
          { id: OPTION.reject, name: t('zcode.permission.reject'), kind: 'reject_once' },
        ]
      : [
          { id: OPTION.allow, name: t('permission.allowOnce'), kind: 'allow_once' },
          { id: OPTION.reject, name: t('zcode.permission.reject'), kind: 'reject_once' },
        ]
    return {
      toolCallId: input.toolCallId,
      toolEntryId: announced.toolEntryId,
      output: announced.output,
      options,
      ...(risk ? { risk } : {}),
      ...(mcpOrigin
        ? {
            mcpTool: {
              server: mcpOrigin.server,
              tool: mcpOrigin.tool,
              rawInput: input.toolInput,
            },
          }
        : {}),
    }
  }

  const runPluginPrecheck = async (): Promise<ZCodePreToolUseOutput | null> => {
    if (!target.hasPermissionPlugins?.() || !target.checkPermissionPlugin) return null
    const request = buildRequest(false)
    if (!request) return null
    const denied = await target.checkPermissionPlugin(request, signal)
    if (signal.aborted) return denyOutput('Turn cancelled')
    if (denied !== null) {
      const picked = optionAnswer(denied)
      const reason =
        picked !== 'cancelled' && picked.note ? picked.note : 'Permission denied by plugin'
      return denyOutput(reason)
    }
    return null
  }

  // Kettu `autoAllow` MCP tools (e.g. `read_kettu_guide`, `list_targets`, `get_session`) are
  // allowed without prompting across build, edit, and plan modes.
  if (!blockedByStepPaths && ctx.autoAllowedTools.has(input.toolName)) {
    const pluginDenied = await runPluginPrecheck()
    if (pluginDenied) return pluginDenied
    return allowOutput('Allowed by Kettu session policy')
  }

  // Respect ZCode's native yolo / guarded modes (guarded keeps its own single-use safety guard),
  // unless the tool call mutates files outside an active workflow `allowed_paths` allowlist.
  if (!blockedByStepPaths && (mode === 'yolo' || mode === 'guarded')) {
    const pluginDenied = await runPluginPrecheck()
    if (pluginDenied) return pluginDenied
    return {}
  }

  // In plan mode, built-in tools follow ZCode's native read-only / deny rules; MCP tools prompt
  // without `allow_always`, matching ZCode's own plan-mode MCP policy.
  if (mode === 'plan' && !mcpOrigin) {
    return {}
  }

  // In build / edit modes, built-in tools ZCode natively allows do not need a Kettu card,
  // unless the tool call mutates files outside an active workflow `allowed_paths` allowlist.
  if (
    !blockedByStepPaths &&
    !mcpOrigin &&
    (mode === 'build' || mode === 'edit') &&
    isNativeAutoAllowed(input, mode)
  ) {
    const pluginDenied = await runPluginPrecheck()
    if (pluginDenied) return pluginDenied
    return {}
  }

  // Session-scoped "Always allow" remembered from an earlier interactive approval in this session.
  // Never auto-allow or offer "Always allow" for mutations blocked by workflow `allowed_paths`.
  const canAlwaysAllow = mode !== 'plan' && risk !== 'destructive' && !blockedByStepPaths
  if (canAlwaysAllow && ctx.alwaysAllowedTools.has(input.toolName)) {
    const pluginDenied = await runPluginPrecheck()
    if (pluginDenied) return pluginDenied
    return allowOutput('Allowed for this session')
  }

  const request = buildRequest(canAlwaysAllow)
  if (!request) {
    return blockedByStepPaths ? denyOutput('Permission denied outside workflow allowed_paths') : {}
  }

  try {
    const answer = await target.requestPermission(request, signal)
    const picked = optionAnswer(answer)
    if (picked === 'cancelled' || picked.optionId === OPTION.reject) {
      const reason =
        picked !== 'cancelled' && picked.note ? picked.note : 'Permission denied by user'
      return denyOutput(reason)
    }
    if (picked.optionId === OPTION.always && canAlwaysAllow) {
      ctx.alwaysAllowedTools.add(input.toolName)
      return allowOutput('Allowed by user for this session')
    }
    return allowOutput('Allowed once by user')
  } catch {
    return denyOutput('Permission request cancelled')
  }
}

/**
 * Generates the self-contained Node.js script ZCode runs for `PreToolUse`.
 * Uses `node:http` directly against `127.0.0.1` so system proxies cannot intercept loopback traffic,
 * and embeds the per-session Bearer token inside the 0o600 script file rather than CLI args/env.
 */
export function renderZCodePermissionHookScript(port: number, token: string): string {
  return [
    "import http from 'node:http'",
    `const PORT = ${JSON.stringify(port)}`,
    `const TOKEN = ${JSON.stringify(token)}`,
    'const chunks = []',
    'for await (const chunk of process.stdin) chunks.push(chunk)',
    'const body = Buffer.concat(chunks)',
    'const req = http.request(',
    '  {',
    "    host: '127.0.0.1',",
    '    port: PORT,',
    `    path: ${JSON.stringify(PERMISSION_PATH)},`,
    "    method: 'POST',",
    '    headers: {',
    "      'content-type': 'application/json',",
    "      'content-length': String(body.length),",
    '      authorization: `Bearer ${TOKEN}`,',
    "      connection: 'close',",
    '    },',
    '  },',
    '  (res) => {',
    '    const reply = []',
    "    res.on('data', (c) => reply.push(c))",
    "    res.on('end', () => {",
    "      const text = Buffer.concat(reply).toString('utf8')",
    '      if (res.statusCode !== 200) {',
    '        process.stderr.write(text || `Permission bridge returned HTTP ${res.statusCode}\\n`)',
    '        process.exitCode = 1',
    '        return',
    '      }',
    '      process.stdout.write(text)',
    '    })',
    '  },',
    ')',
    "req.on('error', (error) => {",
    '  process.stderr.write(`${error.message}\\n`)',
    '  process.exitCode = 1',
    '})',
    'req.end(body)',
    '',
  ].join('\n')
}

function assertSafeCmdValue(value: string, label: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Unsafe control character in Windows hook ${label}`)
  }
}

/** In a batch file, unlike on a command line, `%%` is a literal `%`. */
function batchFileText(value: string): string {
  return value.replace(/"/g, '""').replace(/%/g, '%%')
}

function renderWindowsHookWrapper(nodeRuntime: NodeRuntime, scriptPath: string): string {
  const lines = ['@echo off']
  for (const [key, value] of Object.entries(nodeRuntime.env)) {
    assertSafeCmdValue(key, 'env key')
    assertSafeCmdValue(value, 'env value')
    lines.push(`set "${batchFileText(key.replace(/"/g, ''))}=${batchFileText(value)}"`)
  }
  const cmdParts = [nodeRuntime.command, scriptPath].map((part) => {
    assertSafeCmdValue(part, 'argument')
    return `"${batchFileText(part)}"`
  })
  lines.push(cmdParts.join(' '))
  return `${lines.join('\r\n')}\r\n`
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    let done = false
    req.on('data', (chunk: Buffer) => {
      if (done) return
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        done = true
        reject(new Error('payload_too_large'))
        return
      }
      chunks.push(chunk)
    })
    req.once('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.once('error', (error) => {
      if (done) return
      done = true
      reject(error)
    })
  })
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return
  const payload = `${JSON.stringify(body)}\n`
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(payload, 'utf8')),
  })
  res.end(payload)
}

/**
 * Starts a loopback-only authenticated HTTP server that evaluates ZCode `PreToolUse` hook
 * callbacks for a single session.
 */
export async function startZCodePermissionBridge(
  handle: (input: ZCodePreToolUseInput, signal: AbortSignal) => Promise<ZCodePreToolUseOutput>,
): Promise<ZCodePermissionBridge> {
  const token = randomBytes(32).toString('hex')
  const expectedAuth = `Bearer ${token}`
  const pending = new Set<AbortController>()
  let closed = false

  const server: Server = createServer((req, res) => {
    if (closed) {
      writeJson(res, 503, { error: 'Bridge closed' })
      return
    }
    if (req.method !== 'POST') {
      writeJson(res, 405, { error: 'Method not allowed' })
      return
    }
    if (req.url !== PERMISSION_PATH) {
      writeJson(res, 404, { error: 'Not found' })
      return
    }
    const authHeader =
      typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
    if (!safeTokenEquals(authHeader, expectedAuth)) {
      writeJson(res, 401, { error: 'Unauthorized' })
      return
    }

    const requestAbort = new AbortController()
    pending.add(requestAbort)
    // Listen on `res` (not `req`): in Node.js, `req` emits `close` as soon as the request body
    // finishes streaming, whereas `res` emits `close` before `writableEnded` only on client disconnect.
    const onResClose = (): void => {
      if (!res.writableEnded) requestAbort.abort(new Error('Permission hook disconnected'))
    }
    res.once('close', onResClose)

    void (async () => {
      try {
        const rawText = await readRequestBody(req)
        let parsed: unknown
        try {
          parsed = rawText.trim() ? JSON.parse(rawText) : null
        } catch {
          writeJson(res, 400, { error: 'Invalid JSON' })
          return
        }
        const input = parseZCodePreToolUseInput(parsed)
        if (!input) {
          writeJson(res, 200, {})
          return
        }
        const output = await handle(input, requestAbort.signal)
        writeJson(res, 200, output)
      } catch (error) {
        if ((error as Error)?.message === 'payload_too_large') {
          writeJson(res, 413, { error: 'Payload too large' })
          return
        }
        writeJson(res, 500, { error: 'Permission evaluation failed' })
      } finally {
        res.off('close', onResClose)
        pending.delete(requestAbort)
      }
    })()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  // Never keep the host process alive on its own if cleanup were somehow skipped.
  server.unref()

  const address = server.address() as AddressInfo | null
  if (!address || typeof address.port !== 'number') {
    server.close()
    throw new Error('Could not bind loopback port for ZCode permission bridge')
  }
  const port = address.port
  const url = `http://127.0.0.1:${port}${PERMISSION_PATH}`

  return {
    port,
    url,
    token,
    async installHook(input): Promise<ZCodePermissionHookSpec> {
      const scriptPath = await input.writePrivateFile(
        'permission-hook.mjs',
        renderZCodePermissionHookScript(port, token),
        0o600,
      )
      const envEntries = Object.entries(input.nodeRuntime.env)
      if (envEntries.length === 0) {
        return {
          command: input.nodeRuntime.command,
          args: [scriptPath],
          timeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
        }
      }
      // ZCode strips `ELECTRON_RUN_AS_NODE` from inherited hook environments, so when `nodeRuntime`
      // runs under Electron we pass its env overlay explicitly via `/usr/bin/env` (POSIX) or a
      // private `.cmd` wrapper (Windows).
      if (input.platform === 'win32') {
        const cmdPath = await input.writePrivateFile(
          'permission-hook.cmd',
          renderWindowsHookWrapper(input.nodeRuntime, scriptPath),
          0o600,
        )
        return {
          command: input.comspec?.trim() || 'cmd.exe',
          args: ['/d', '/c', literalPercents(cmdPath)],
          timeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
        }
      }
      return {
        command: '/usr/bin/env',
        args: [
          ...envEntries.map(([key, value]) => `${key}=${value}`),
          input.nodeRuntime.command,
          scriptPath,
        ],
        timeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
      }
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      for (const abort of pending) abort.abort(new Error('ZCode permission bridge closed'))
      pending.clear()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}
