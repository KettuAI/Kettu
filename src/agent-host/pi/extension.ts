// Kettu's extension for Pi, which each session's process loads with `-e`: Pi takes MCP servers
// only from its own configuration or from an extension, and names its model scope only to one.
// The extension is written into Kettu's harnesses folder; the user's own folders are left alone.

import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { McpServer } from '../connection'
import { ENTRY_MEMORY_TOOLS, REMEMBER_TOOL } from '../memory/tools'
import { PLAN_TOOL } from '../plan-tool'
import { SERVICE_NAME } from '../service-name'

/** The oldest pi with `registerMcpServer` and MCP support of its own. */
export const EXTENSION_SINCE = '1.0.0'
/** A session's MCP servers as JSON, in its process's environment; the extension's only. */
export const SERVERS_VARIABLE = 'KETTU_MCP_SERVERS'
/** Set on Pi session resume/rewind so the extension waits briefly for enabled 3rd-party MCP servers. */
export const MCP_RESUME_WAIT_VARIABLE = 'KETTU_MCP_RESUME_WAIT'
/** Optional bounded timeout override (ms) for waiting on 3rd-party MCP servers on resume/rewind. */
export const MCP_RESUME_WAIT_MS_VARIABLE = 'KETTU_MCP_RESUME_WAIT_MS'
/** Default bounded wait (ms) for enabled 3rd-party MCP servers on Pi session resume/rewind. */
export const DEFAULT_MCP_RESUME_WAIT_MS = 3_000
/** Polling interval (ms) while waiting for 3rd-party MCP server tools to register in Pi. */
export const MCP_RESUME_POLL_MS = 50
/** 单会话静态模型服务商定义 JSON，扩展加载后立即消费并从环境变量删除。 */
export const PROVIDERS_VARIABLE = 'KETTU_MODEL_PROVIDERS'
/** Set for a session whose model scope the extension reports. */
export const SCOPE_VARIABLE = 'KETTU_MODEL_SCOPE'
/** The status the extension sets to the session's model scope, as `{"models": [...]}`. */
export const SCOPE_STATUS = 'kettu.model-scope'
/** Set for a session where the extension registers Kettu's internal tree navigation command. */
export const NAVIGATE_VARIABLE = 'KETTU_TREE_NAV'
/** Internal slash command the extension registers to invoke Pi's native `ctx.navigateTree`. */
export const NAVIGATE_COMMAND = '__kettu_navigate_tree'
/** The status the extension emits once the internal tree navigation command is registered. */
export const NAVIGATE_READY_STATUS = 'kettu.navigate-tree-ready'
/** The status the extension emits with each internal tree navigation outcome. */
export const NAVIGATE_STATUS = 'kettu.navigate-tree'
/** Set for a session where Kettu's extension gates every tool call via Kettu's permission rules. */
export const PERMISSION_GATE_VARIABLE = 'KETTU_PERMISSION_GATE'
/** Set alongside `KETTU_PERMISSION_GATE` when Kettu's 5-tier permission modes and Plan mode are enabled. */
export const PERMISSION_MODES_VARIABLE = 'KETTU_PERMISSION_MODES'
/** Set alongside `KETTU_PERMISSION_GATE` when Kettu enforces an outer managed-session scope. */
export const PERMISSION_ENFORCED_VARIABLE = 'KETTU_PERMISSION_ENFORCED'
/** Per-process nonce authenticating permission gate requests from Kettu's extension. */
export const PERMISSION_NONCE_VARIABLE = 'KETTU_PERMISSION_NONCE'
/** JSON list of exact tool names auto-allowed by the permission gate. */
export const PERMISSION_AUTO_ALLOW_VARIABLE = 'KETTU_PERMISSION_AUTO_ALLOW'
/**
 * Public, read-only global symbol key exposing Kettu's active permission gate state inside Pi's
 * extension runtime (`Object.freeze({ active: true, enforced: boolean, modes: boolean })`).
 * User guardrail extensions can inspect `globalThis[Symbol.for('kettu.permissionGate')]` and defer.
 */
export const PERMISSION_GATE_SYMBOL_KEY = 'kettu.permissionGate'
/** Optional Kettu-authoritative project trust decision (`yes` | `no`) for Pi 1.8+. */
export const PROJECT_TRUST_VARIABLE = 'KETTU_PROJECT_TRUST'
/** Path to a per-session JSON manifest listing skill root folders for `resources_discover`. */
export const SKILL_ROOTS_FILE_VARIABLE = 'KETTU_SKILL_ROOTS_FILE'
/** Internal confirm dialog title reserved for Kettu's tool permission gate. */
export const PERMISSION_TITLE = '__kettu_permission__'
/** Set for a session whose every tool call goes past Kettu's plugins before it runs. */
export const TOOL_CHECK_VARIABLE = 'KETTU_TOOL_CHECK'
/** Internal input dialog title a tool about to run is shown under; a value is why it must not. */
export const TOOL_CHECK_TITLE = '__kettu_tool_check__'
/** Internal confirm dialog title used in `before_agent_start` to check whether Plan mode is active. */
export const PLAN_CHECK_TITLE = '__kettu_plan_mode__'
/** Internal input dialog title used by `exit_plan_mode` to present Kettu's Plan approval card. */
export const EXIT_PLAN_TITLE = '__kettu_exit_plan__'
/** Extension-registered tool that submits a Markdown plan for user approval in Plan mode. */
export const EXIT_PLAN_TOOL = 'exit_plan_mode'

/** Provider tool names in Pi are limited to 64 characters of `[A-Za-z0-9_-]`. */
const MAX_PI_MCP_TOOL_NAME_LENGTH = 64

/**
 * Exact tool name Pi's built-in MCP extension registers for `server` and `tool`, matching
 * `createMcpToolName` in `@earendil-works/pi-mcp`.
 */
export function piMcpToolName(server: string, tool: string): string {
  const name = `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, '_')
  if (name.length <= MAX_PI_MCP_TOOL_NAME_LENGTH) return name
  const hash = createHash('sha256').update(`${server}\0${tool}`).digest('hex').slice(0, 8)
  return `${name.slice(0, MAX_PI_MCP_TOOL_NAME_LENGTH - hash.length - 1)}_${hash}`
}

/**
 * Exact tool names the permission gate auto-allows (including when invoked via Pi's `codemode`
 * with a `parentToolCallId`): Kettu's own `autoAllow` tools (registered on Kettu's `SERVICE_NAME`
 * HTTP server) plus Pi's built-in read-only `tool_search` catalog lookup so deferred Kettu tools
 * remain discoverable. Third-party MCP servers and non-auto-allowed tools are never included.
 */
export function piAutoAllowTools(servers: readonly McpServer[]): string[] {
  const taken = new Set<string>()
  const allowed = new Set<string>(['tool_search'])
  for (const server of servers) {
    if (server.type === 'sse') continue
    const registered = serverName(server.name, taken)
    if (server.type !== 'http' || server.name !== SERVICE_NAME) continue
    for (const tool of server.autoAllow ?? []) {
      if (tool !== '') allowed.add(piMcpToolName(registered, tool))
    }
  }
  return [...allowed]
}

/**
 * Fallback direct tools for Kettu's MCP server when the caller does not pass a per-session
 * `directTools` list: only the upfront entry tools (plan, memory entries, and `create_artifact`).
 * Non-entry artifact tools, `read_kettu_guide`, and `list_memories` stay deferred behind Pi's
 * `tool_search` so first-turn context stays lean.
 */
export const DIRECT_TOOLS: readonly string[] = [
  PLAN_TOOL,
  REMEMBER_TOOL,
  ...ENTRY_MEMORY_TOOLS,
  'create_artifact',
]

/** Tools marked alwaysLoad for other harnesses that Pi intentionally keeps deferred. */
const PI_DEFERRED_ALWAYS_LOAD: ReadonlySet<string> = new Set(['browser_navigate'])

/** The arguments that leave out the servers of pi's own `mcp.json` that Kettu's stand in for. */
export function piLeftOut(servers: readonly McpServer[]): string[] {
  const names = new Set(servers.flatMap((server) => server.replaces ?? []))
  if (names.size === 0) return []
  const tools = [...names].map((name) => `mcp__${name.replace(/[^A-Za-z0-9_]/g, '_')}__*`)
  return ['--exclude-tools', tools.join(',')]
}

/** An MCP server as the extension registers it: pi's name for it and its `mcpServers` entry. */
export interface PiServer {
  name: string
  config: Record<string, unknown>
}

/** A name pi takes for an MCP server: letters, digits, `_` and `-`, none twice. */
function serverName(name: string, taken: Set<string>): string {
  const base = name.replace(/[^A-Za-z0-9_-]/g, '_') || 'mcp'
  // Pi counts names that differ only in `-` and `_` as one server.
  const key = (value: string): string => value.replace(/-/g, '_').toLowerCase()
  let candidate = base
  for (let n = 2; taken.has(key(candidate)); n++) candidate = `${base}_${n}`
  taken.add(key(candidate))
  return candidate
}

/**
 * The servers a session hands pi. Kettu's own service declares `DIRECT_TOOLS` and defers the rest;
 * another server keeps pi's own exposure. SSE servers are left out, which pi does not speak.
 * An extension that connects them in pi's place, `byExtension`, knows no exposure.
 */
export function piServers(servers: readonly McpServer[], byExtension = false): PiServer[] {
  const taken = new Set<string>()
  const list: PiServer[] = []
  for (const server of servers) {
    if (server.type === 'sse') continue
    const name = serverName(server.name, taken)
    if (server.type === 'stdio') {
      const env = Object.fromEntries(server.env.map((variable) => [variable.name, variable.value]))
      list.push({
        name,
        config: {
          command: server.command,
          args: server.args,
          ...(server.env.length > 0 ? { env } : {}),
        },
      })
      continue
    }
    const headers = Object.fromEntries(server.headers.map((header) => [header.name, header.value]))
    const directTools =
      server.name === SERVICE_NAME && !byExtension
        ? (server.directTools ?? DIRECT_TOOLS).filter(
            (tool) => tool !== '' && !PI_DEFERRED_ALWAYS_LOAD.has(tool),
          )
        : null
    list.push({
      name,
      config: {
        url: server.url,
        ...(server.headers.length > 0 ? { headers } : {}),
        ...(directTools !== null
          ? {
              exposure: 'deferred',
              toolExposure: Object.fromEntries(directTools.map((tool) => [tool, 'direct'])),
            }
          : {}),
      },
    })
  }
  return list
}

/**
 * The extension: registers the session's MCP servers with pi's own MCP support and drops the
 * variable that carried them, so the commands pi runs never inherit a token. Once the session
 * starts it reports the models pi scoped it to (`ctx.scopedModels`, as `provider/id`, none when pi
 * has no scope) as a status, once per process: pi's RPC lists every signed-in model. Kept on
 * `globalThis` for a `/reload`, which loads the extension again in the same process. Without
 * `registerMcpServer` (pi before 1.0.0) it registers nothing.
 */
export const PI_EXTENSION_SOURCE = `// Written by Kettu: gives Pi's Kettu sessions Kettu's MCP servers, skill roots, and reports their model scope.
import { readFileSync, unlinkSync } from 'node:fs'
const HELD = Symbol.for('kettu.session')
const GATE_STATE = Symbol.for(${JSON.stringify(PERMISSION_GATE_SYMBOL_KEY)})

function parse(text) {
  try {
    const list = JSON.parse(text || '[]')
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

function readSkillPaths(file) {
  if (typeof file !== 'string' || file === '') return []
  try {
    const raw = readFileSync(file, 'utf8')
    return parse(raw).filter((entry) => typeof entry === 'string' && entry !== '')
  } catch (error) {
    console.error('Kettu could not read skill roots file ' + file + ': ' + error)
    return []
  } finally {
    try {
      unlinkSync(file)
    } catch {}
  }
}

// Placeholder UUIDs (e.g. "<uuid>" or "<uuid>-0") emitted by some gateways when no native
// encrypted reasoning payload exists are not replayable encrypted_content.
const PLACEHOLDER_ENCRYPTED_CONTENT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-\\d+)?$/i

function isReasoningTextPart(part) {
  return Boolean(part && typeof part === 'object' && part.type === 'reasoning_text')
}

function hasReplayableSummary(summary) {
  if (!Array.isArray(summary) || summary.length === 0) return false
  for (const part of summary) {
    if (isReasoningTextPart(part)) continue
    if (typeof part === 'string' && part.trim().length > 0) return true
    if (
      part &&
      typeof part === 'object' &&
      typeof part.text === 'string' &&
      part.text.trim().length > 0
    ) {
      return true
    }
  }
  return false
}

function hasReplayableEncryptedContent(encryptedContent) {
  if (typeof encryptedContent !== 'string') return false
  const trimmed = encryptedContent.trim()
  return trimmed.length > 0 && !PLACEHOLDER_ENCRYPTED_CONTENT_RE.test(trimmed)
}

function hasNonEmptyReasoningText(content) {
  for (const part of content) {
    if (isReasoningTextPart(part) && typeof part.text === 'string' && part.text.trim().length > 0) {
      return true
    }
  }
  return false
}

function hasReplayableContentParts(parts) {
  for (const part of parts) {
    if (typeof part === 'string' && part.trim().length > 0) return true
    if (!part || typeof part !== 'object') continue
    if (typeof part.text === 'string') {
      if (part.text.trim().length > 0) return true
      continue
    }
    return true
  }
  return false
}

function sanitizeContentArray(content) {
  let changed = false
  const filtered = []
  for (const part of content) {
    if (isReasoningTextPart(part)) {
      changed = true
      continue
    }
    filtered.push(part)
  }
  return { changed, filtered }
}

function sanitizeMessageList(items, isResponsesInput) {
  let changed = false
  const next = []
  for (const item of items) {
    if (isReasoningTextPart(item)) {
      changed = true
      continue
    }
    if (!item || typeof item !== 'object' || !Array.isArray(item.content)) {
      next.push(item)
      continue
    }
    const { changed: contentChanged, filtered } = sanitizeContentArray(item.content)
    if (!contentChanged) {
      next.push(item)
      continue
    }
    if (isResponsesInput && item.type === 'reasoning') {
      if (hasReplayableContentParts(filtered)) {
        changed = true
        next.push({ ...item, content: filtered })
      } else if (hasReplayableSummary(item.summary)) {
        changed = true
        const { content: _removed, ...rest } = item
        next.push(rest)
      } else if (hasNonEmptyReasoningText(item.content)) {
        // Summary is empty and reasoning_text is the only readable reasoning content; keep the
        // item intact so Responses gateways without native summary/encrypted_content (or with
        // placeholder values) do not reject history replay with HTTP 400.
        next.push(item)
      } else if (hasReplayableEncryptedContent(item.encrypted_content)) {
        changed = true
        const { content: _removed, ...rest } = item
        next.push(rest)
      } else {
        // No summary, no readable reasoning_text, and no replayable encrypted_content:
        // drop the empty reasoning shell rather than emitting an unreplayable summary: [] item.
        changed = true
      }
      continue
    }
    changed = true
    if (filtered.length > 0) {
      next.push({ ...item, content: filtered })
    } else if (Array.isArray(item.tool_calls) && item.tool_calls.length > 0) {
      next.push({ ...item, content: null })
    }
  }
  return changed ? next : null
}

// Strip \`type: 'reasoning_text'\` content blocks before sending requests to OpenAI-compatible
// endpoints/gateways (e.g. Responses-to-Chat routers) that reject replayed reasoning_text parts
// with HTTP 400 validation errors, while preserving Responses reasoning items whose only
// replayable reasoning content lives in \`reasoning_text\`.
function sanitizeProviderPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined
  const nextInput = Array.isArray(payload.input) ? sanitizeMessageList(payload.input, true) : null
  const nextMessages = Array.isArray(payload.messages)
    ? sanitizeMessageList(payload.messages, false)
    : null
  if (!nextInput && !nextMessages) return undefined
  return {
    ...payload,
    ...(nextInput ? { input: nextInput } : {}),
    ...(nextMessages ? { messages: nextMessages } : {}),
  }
}

function parseWaitMs(value) {
  if (typeof value !== 'string' || value.trim() === '') return ${DEFAULT_MCP_RESUME_WAIT_MS}
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) return ${DEFAULT_MCP_RESUME_WAIT_MS}
  return Math.min(10_000, Math.floor(parsed))
}

function thirdPartyMcpPrefixes(servers) {
  if (!Array.isArray(servers)) return []
  const prefixes = new Set()
  for (const server of servers) {
    if (!server || typeof server.name !== 'string' || server.name === '') continue
    if (server.name === ${JSON.stringify(SERVICE_NAME)}) continue
    if (server.config && typeof server.config === 'object' && server.config.enabled === false) {
      continue
    }
    prefixes.add('mcp__' + server.name.replace(/[^A-Za-z0-9_]/g, '_') + '__')
  }
  return [...prefixes]
}

function hasPriorSessionHistory(ctx) {
  const manager = ctx?.sessionManager
  if (!manager || typeof manager !== 'object') return false
  let entries = null
  try {
    if (typeof manager.getBranch === 'function') entries = manager.getBranch()
    else if (typeof manager.getEntries === 'function') entries = manager.getEntries()
  } catch {
    return false
  }
  if (!Array.isArray(entries) || entries.length === 0) return false
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.type === 'branch_summary' || entry.type === 'compaction') return true
    if (entry.type === 'message') {
      const role = entry.message?.role
      if (role === 'assistant' || role === 'toolResult') return true
    }
  }
  return false
}

function allThirdPartyMcpReady(pi, prefixes) {
  const rawTools =
    typeof pi.getAllTools === 'function'
      ? pi.getAllTools()
      : typeof pi.getActiveTools === 'function'
        ? pi.getActiveTools()
        : null
  if (!Array.isArray(rawTools)) return true
  const names = rawTools
    .map((tool) => (typeof tool === 'string' ? tool : tool?.name))
    .filter((name) => typeof name === 'string')
  return prefixes.every((prefix) => names.some((name) => name.startsWith(prefix)))
}

async function waitForThirdPartyMcp(pi, prefixes, maxWaitMs, signal) {
  if (prefixes.length === 0 || maxWaitMs <= 0 || signal?.aborted) return
  if (allThirdPartyMcpReady(pi, prefixes)) return
  const deadline = Date.now() + maxWaitMs
  while (!signal?.aborted) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return
    const delay = Math.min(${MCP_RESUME_POLL_MS}, remaining)
    await new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, delay)
      timer.unref?.()
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
    })
    if (allThirdPartyMcpReady(pi, prefixes)) return
  }
}

export default function kettu(pi) {
  const env = process.env
  const skillRootsFile = env.${SKILL_ROOTS_FILE_VARIABLE}
  const mcpResumeWait = env.${MCP_RESUME_WAIT_VARIABLE} === '1'
  const held = globalThis[HELD] ?? {
    servers: parse(env.${SERVERS_VARIABLE}),
    mcpResumeWait,
    mcpWaitPending: mcpResumeWait,
    mcpResumeWaitMs: parseWaitMs(env.${MCP_RESUME_WAIT_MS_VARIABLE}),
    mcpFirstTurnChecked: false,
    providers: parse(env.${PROVIDERS_VARIABLE}),
    skillPaths: readSkillPaths(skillRootsFile),
    scope: env.${SCOPE_VARIABLE} === '1',
    scopeSent: false,
    treeNav: env.${NAVIGATE_VARIABLE} === '1',
    treeNavSent: false,
    permissionGate: env.${PERMISSION_GATE_VARIABLE} === '1',
    permissionModes: env.${PERMISSION_MODES_VARIABLE} === '1',
    permissionEnforced: env.${PERMISSION_ENFORCED_VARIABLE} === '1',
    toolCheck: env.${TOOL_CHECK_VARIABLE} === '1',
    permissionNonce: typeof env.${PERMISSION_NONCE_VARIABLE} === 'string' ? env.${PERMISSION_NONCE_VARIABLE} : '',
    autoAllow: new Set(
      parse(env.${PERMISSION_AUTO_ALLOW_VARIABLE}).filter((name) => typeof name === 'string'),
    ),
    projectTrust:
      env.${PROJECT_TRUST_VARIABLE} === 'yes' || env.${PROJECT_TRUST_VARIABLE} === 'no'
        ? env.${PROJECT_TRUST_VARIABLE}
        : null,
    planActive: false,
  }
  globalThis[HELD] = held
  delete env.${SERVERS_VARIABLE}
  delete env.${MCP_RESUME_WAIT_VARIABLE}
  delete env.${MCP_RESUME_WAIT_MS_VARIABLE}
  delete env.${PROVIDERS_VARIABLE}
  delete env.${SKILL_ROOTS_FILE_VARIABLE}
  delete env.${SCOPE_VARIABLE}
  delete env.${NAVIGATE_VARIABLE}
  delete env.${PERMISSION_GATE_VARIABLE}
  delete env.${PERMISSION_MODES_VARIABLE}
  delete env.${PERMISSION_ENFORCED_VARIABLE}
  delete env.${TOOL_CHECK_VARIABLE}
  delete env.${PERMISSION_NONCE_VARIABLE}
  delete env.${PERMISSION_AUTO_ALLOW_VARIABLE}
  delete env.${PROJECT_TRUST_VARIABLE}
  if (held.permissionGate) {
    globalThis[GATE_STATE] = Object.freeze({
      active: true,
      enforced: held.permissionEnforced,
      modes: held.permissionModes,
    })
  }
  if (typeof pi.on === 'function') {
    pi.on('before_provider_request', (event) => sanitizeProviderPayload(event?.payload))
  }
  if (Array.isArray(held.skillPaths) && held.skillPaths.length > 0 && typeof pi.on === 'function') {
    pi.on('resources_discover', () => ({ skillPaths: [...held.skillPaths] }))
  }
  if (held.projectTrust !== null && typeof pi.on === 'function') {
    pi.on('project_trust', () => ({ trusted: held.projectTrust, remember: false }))
  }
  if (Array.isArray(held.providers) && typeof pi.registerProvider === 'function') {
    for (const provider of held.providers) {
      if (!provider || typeof provider.providerKey !== 'string') continue
      try {
        pi.registerProvider(provider.providerKey, {
          name: provider.name,
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
          api: provider.api,
          ...(provider.headers && typeof provider.headers === 'object'
            ? { headers: provider.headers }
            : {}),
          models: Array.isArray(provider.models) ? provider.models : [],
        })
      } catch (error) {
        console.error('Kettu could not register provider ' + provider.providerKey + ': ' + error)
      }
    }
  }
  if (held.permissionGate && held.permissionModes && typeof pi.registerTool === 'function') {
    try {
      pi.registerTool({
        name: ${JSON.stringify(EXIT_PLAN_TOOL)},
        label: 'Exit plan mode',
        description:
          'Submit your completed Markdown implementation plan for user review and approval to exit read-only Plan mode.',
        parameters: {
          type: 'object',
          properties: {
            plan: {
              type: 'string',
              description: 'Complete implementation plan in Markdown.',
            },
          },
          required: ['plan'],
          additionalProperties: false,
        },
        defaultActive: false,
        executionMode: 'sequential',
        execute: async (toolCallId, params, signal, _onUpdate, ctx) => {
          const plan = typeof params?.plan === 'string' ? params.plan.trim() : ''
          if (!plan) {
            return {
              content: [
                {
                  type: 'text',
                  text: 'Plan markdown must not be empty. Pass your complete plan in the \`plan\` parameter and call exit_plan_mode again.',
                },
              ],
              isError: true,
            }
          }
          if (!held.permissionNonce || !ctx?.hasUI || typeof ctx?.ui?.input !== 'function') {
            return {
              content: [{ type: 'text', text: 'Plan approval is unavailable in this session.' }],
              isError: true,
            }
          }
          try {
            const payload = JSON.stringify({
              nonce: held.permissionNonce,
              toolCallId: typeof toolCallId === 'string' ? toolCallId : '',
              plan,
            })
            const raw = await ctx.ui.input(
              ${JSON.stringify(EXIT_PLAN_TITLE)},
              payload,
              signal ? { signal } : undefined,
            )
            if (typeof raw !== 'string' || raw === '') {
              return {
                content: [{ type: 'text', text: 'Plan approval was cancelled by the user.' }],
                isError: true,
              }
            }
            let outcome = null
            try {
              outcome = JSON.parse(raw)
            } catch {
              outcome = null
            }
            if (outcome?.approved === true) {
              held.planActive = false
              if (
                typeof pi.getActiveTools === 'function' &&
                typeof pi.setActiveTools === 'function'
              ) {
                try {
                  pi.setActiveTools(
                    pi.getActiveTools().filter((name) => name !== ${JSON.stringify(EXIT_PLAN_TOOL)}),
                  )
                } catch {}
              }
              const nextMode =
                typeof outcome.mode === 'string' && outcome.mode ? outcome.mode : 'auto'
              return {
                content: [
                  {
                    type: 'text',
                    text:
                      'Plan approved by the user. Switched to ' +
                      nextMode +
                      ' mode. Proceed to implement the approved plan.',
                  },
                ],
              }
            }
            const note = typeof outcome?.note === 'string' ? outcome.note.trim() : ''
            return {
              content: [
                {
                  type: 'text',
                  text: note
                    ? 'The user wants you to keep planning and revise the plan. Their note: ' +
                      note +
                      '\\nStay in Plan mode, revise the plan, and call exit_plan_mode again when ready.'
                    : 'The user wants to keep planning and will say what to change in the plan. Stay in Plan mode; stop and wait for their next message.',
                },
              ],
            }
          } catch {
            return {
              content: [{ type: 'text', text: 'Plan approval was cancelled by the user.' }],
              isError: true,
            }
          }
        },
      })
    } catch (error) {
      console.error('Kettu could not register exit_plan_mode: ' + error)
    }
  }
  if (held.permissionGate && held.permissionModes && typeof pi.on === 'function') {
    pi.on('before_agent_start', async (event, ctx) => {
      let isPlan = false
      if (held.permissionNonce && ctx?.hasUI && typeof ctx?.ui?.confirm === 'function') {
        try {
          isPlan =
            (await ctx.ui.confirm(${JSON.stringify(PLAN_CHECK_TITLE)}, held.permissionNonce)) ===
            true
        } catch {
          isPlan = false
        }
      }
      held.planActive = isPlan
      if (typeof pi.getActiveTools === 'function' && typeof pi.setActiveTools === 'function') {
        try {
          const active = pi.getActiveTools()
          const hasTool = active.includes(${JSON.stringify(EXIT_PLAN_TOOL)})
          if (isPlan && !hasTool) {
            pi.setActiveTools([...active, ${JSON.stringify(EXIT_PLAN_TOOL)}])
          } else if (!isPlan && hasTool) {
            pi.setActiveTools(active.filter((name) => name !== ${JSON.stringify(EXIT_PLAN_TOOL)}))
          }
        } catch {}
      }
      if (!isPlan) return undefined
      const guidance =
        'You are currently in read-only Plan mode. Explore the codebase using read-only tools (read, grep, find, ls) and do not modify files or run shell commands. When your implementation plan is ready, call the \`exit_plan_mode\` tool with the full Markdown plan so the user can review and approve it before you make changes.'
      const base = typeof event?.systemPrompt === 'string' ? event.systemPrompt : ''
      return { systemPrompt: base ? base + '\\n\\n' + guidance : guidance }
    })
  }
  if (held.toolCheck && typeof pi.on === 'function') {
    pi.on('tool_call', async (event, ctx) => {
      const toolName = typeof event?.toolName === 'string' ? event.toolName : ''
      if (
        toolName === '' ||
        toolName === ${JSON.stringify(EXIT_PLAN_TOOL)} ||
        !held.permissionNonce ||
        !ctx?.hasUI ||
        typeof ctx?.ui?.input !== 'function'
      ) {
        return undefined
      }
      try {
        const reason = await ctx.ui.input(
          ${JSON.stringify(TOOL_CHECK_TITLE)},
          JSON.stringify({
            nonce: held.permissionNonce,
            toolCallId: typeof event?.toolCallId === 'string' ? event.toolCallId : '',
            toolName,
            input: event?.input ?? {},
            parentToolCallId:
              typeof event?.parentToolCallId === 'string' && event.parentToolCallId !== ''
                ? event.parentToolCallId
                : null,
          }),
        )
        return typeof reason === 'string' && reason !== '' ? { block: true, reason } : undefined
      } catch {
        return undefined
      }
    })
  }
  if (held.permissionGate && typeof pi.on === 'function') {
    pi.on('tool_call', async (event, ctx) => {
      const toolName = typeof event?.toolName === 'string' ? event.toolName : ''
      const parentToolCallId =
        typeof event?.parentToolCallId === 'string' && event.parentToolCallId !== ''
          ? event.parentToolCallId
          : null
      if (
        toolName !== '' &&
        ((!parentToolCallId &&
          held.permissionModes &&
          toolName === ${JSON.stringify(EXIT_PLAN_TOOL)}) ||
          held.autoAllow.has(toolName))
      ) {
        return undefined
      }
      if (!held.permissionNonce || !ctx?.hasUI || typeof ctx?.ui?.confirm !== 'function') {
        return { block: true, reason: 'Tool call blocked: Kettu permission gate is unavailable' }
      }
      try {
        const payload = JSON.stringify({
          nonce: held.permissionNonce,
          toolCallId: typeof event?.toolCallId === 'string' ? event.toolCallId : '',
          toolName,
          input: event?.input ?? {},
          parentToolCallId,
        })
        const allowed = await ctx.ui.confirm(${JSON.stringify(PERMISSION_TITLE)}, payload)
        if (allowed === true) return undefined
        return {
          block: true,
          reason: held.planActive
            ? 'Blocked in Plan mode (read-only): do not modify files or run commands. Use read-only tools and call exit_plan_mode with your Markdown plan when ready for approval.'
            : 'Tool call denied by Kettu permission policy',
        }
      } catch {
        return { block: true, reason: 'Tool call denied by Kettu permission policy' }
      }
    })
  }
  if (held.treeNav && typeof pi.registerCommand === 'function') {
    try {
      pi.registerCommand(${JSON.stringify(NAVIGATE_COMMAND)}, {
        description: 'Internal Kettu session tree navigation',
        handler: async (args, ctx) => {
          let reqId = ''
          try {
            const parsed = JSON.parse(args || '{}')
            reqId = typeof parsed.reqId === 'string' ? parsed.reqId : ''
            const targetId = typeof parsed.targetId === 'string' ? parsed.targetId : ''
            if (!targetId) throw new Error('Missing targetId')
            if (typeof ctx?.navigateTree !== 'function') {
              throw new Error('Tree navigation is unavailable in this Pi version')
            }
            const res = await ctx.navigateTree(targetId, { summarize: false })
            if (!res?.cancelled) held.mcpWaitPending = true
            if (typeof ctx?.ui?.setStatus === 'function') {
              ctx.ui.setStatus(
                ${JSON.stringify(NAVIGATE_STATUS)},
                JSON.stringify({ reqId, ok: true, cancelled: Boolean(res?.cancelled) }),
              )
            }
          } catch (error) {
            if (typeof ctx?.ui?.setStatus === 'function') {
              ctx.ui.setStatus(
                ${JSON.stringify(NAVIGATE_STATUS)},
                JSON.stringify({
                  reqId,
                  ok: false,
                  error: error instanceof Error ? error.message : String(error),
                }),
              )
            }
          }
        },
      })
    } catch (error) {
      console.error('Kettu could not register tree navigation: ' + error)
    }
  }
  if ((held.scope || held.treeNav) && typeof pi.on === 'function') {
    pi.on('session_start', (_event, ctx) => {
      if (typeof ctx?.ui?.setStatus !== 'function') return
      if (held.scope && !held.scopeSent) {
        held.scopeSent = true
        const scoped = Array.isArray(ctx.scopedModels) ? ctx.scopedModels : []
        const models = scoped
          .filter((entry) => entry?.model?.provider && entry?.model?.id)
          .map((entry) => entry.model.provider + '/' + entry.model.id)
        try {
          ctx.ui.setStatus(${JSON.stringify(SCOPE_STATUS)}, JSON.stringify({ models }))
        } catch (error) {
          console.error('Kettu could not pass on the model scope: ' + error)
        }
      }
      if (held.treeNav && !held.treeNavSent && typeof pi.registerCommand === 'function') {
        held.treeNavSent = true
        try {
          ctx.ui.setStatus(${JSON.stringify(NAVIGATE_READY_STATUS)}, '1')
        } catch (error) {
          console.error('Kettu could not report tree navigation readiness: ' + error)
        }
      }
    })
  }
  const thirdPartyPrefixes = thirdPartyMcpPrefixes(held.servers)
  if (thirdPartyPrefixes.length > 0 && typeof pi.on === 'function') {
    pi.on('session_start', (event) => {
      if (event?.reason === 'resume' || event?.reason === 'fork') {
        held.mcpWaitPending = true
      }
    })
    pi.on('session_tree', () => {
      held.mcpWaitPending = true
    })
    pi.on('before_agent_start', async (event, ctx) => {
      const shouldWait =
        held.mcpWaitPending === true || (!held.mcpFirstTurnChecked && hasPriorSessionHistory(ctx))
      held.mcpFirstTurnChecked = true
      held.mcpWaitPending = false
      if (!shouldWait) return undefined
      try {
        await waitForThirdPartyMcp(
          pi,
          thirdPartyPrefixes,
          held.mcpResumeWaitMs,
          event?.signal ?? ctx?.signal,
        )
      } catch {}
      return undefined
    })
  }
  if (typeof pi.registerMcpServer !== 'function') return
  for (const server of held.servers) {
    try {
      pi.registerMcpServer(server.name, server.config)
    } catch (error) {
      // Pi does not start with an extension that throws; the session goes on without the server.
      console.error('Kettu could not add the MCP server ' + server.name + ': ' + error)
    }
  }
}
`

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12)
}

/**
 * Writes `contents` to `file` unless it holds them already. Named by their digest, so instances of
 * different versions never replace a file another may be starting Pi with.
 */
async function ensureFile(file: string, contents: string, mode: number): Promise<void> {
  const current = await readFile(file, 'utf8').catch(() => null)
  if (current === contents) return
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(tmp, contents, { mode })
    await chmod(tmp, mode)
    await rename(tmp, file)
  } finally {
    await rm(tmp, { force: true })
  }
}

/** The extension's file, written into `dir` when missing. */
export async function piExtension(dir: string): Promise<string> {
  const file = path.join(dir, `kettu-${digest(PI_EXTENSION_SOURCE)}.mjs`)
  await ensureFile(file, PI_EXTENSION_SOURCE, 0o644)
  return file
}

/**
 * Writes a per-session JSON manifest of skill root folders for Kettu's Pi extension to read via
 * `resources_discover`, avoiding Windows `cmd.exe` (8,191) and `CreateProcessW` (32,767) argv limits.
 */
export async function writePiSkillRootsFile(
  dir: string,
  skillRoots: readonly string[],
): Promise<string> {
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, `skill-roots-${process.pid}-${randomBytes(6).toString('hex')}.json`)
  await writeFile(file, JSON.stringify(skillRoots), { mode: 0o600 })
  return file
}
