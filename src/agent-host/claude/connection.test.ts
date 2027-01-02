import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PLUGIN_CONTROLS_DEFAULT } from '@shared/plugin-controls'
import type { AgentAccount, SessionSummary } from '@shared/agent-host'
import {
  applyPatches,
  threadFromSnapshot,
  type ConfigOption,
  type SessionView,
  type ThreadEntry,
  type ThreadState,
  type ToolEntry,
} from '@shared/thread'
import type { LaunchSpec } from '../catalog'
import { CLAUDE_CODE } from '../catalog'
import type { MarketServer } from '@shared/marketplace'
import {
  AgentRequestError,
  RewindPointMissingError,
  SideQuestionUnsupported,
  type SessionOptions,
  type PermissionAnswer,
  type PermissionRequest,
  type SessionTarget,
  type FolderHooks,
  type ProjectHooksGate,
  type ToolStop,
} from '../connection'
import type { HostedContext, HostedSpawnOptions } from '../driver'
import { libraryServers, parseMarketKeys, type OwnServer } from '../marketplace/servers'
import { askSmallModelWithModel } from '../outline-titles'
import { planMarkdown } from '../plan-revision'
import { limitsResponseAt } from '../session-updates'
import {
  newTurnScope,
  type MapperContext,
  type MapperEffect,
  type MapperOutput,
} from '../session-updates'
import { FakeChild, FakeClaudeSdk, type FakeQuery } from '../testing/fake-claude-sdk'
import { AgentOptionsStore, agentOptionsFile } from '../agent-options'
import { offered, pickedValues } from '../started-options'
import { NATIVE_SIDE_BOUNDARY, nativeSidePrompt } from '../side-chat'
import {
  canUseClaudeGenerateSessionTitle,
  ClaudeConnection,
  isFalseErrorClaudeResult,
  isRecognizedClaudeModel,
  promptContent,
  type ClaudeConnectionOptions,
} from './connection'
import { claudeSdkDriver } from './driver'
import { ignoreSdkCostOnOpen, isNonClaudeModel } from './result-usage'
import {
  ANSWER_IN_REPLY,
  CANCELLED,
  QUESTION_UNREADABLE,
  QUESTIONS_SKIPPED,
  REJECTED,
} from './permissions'
import type {
  ApiUsage,
  PostModelSwitchHookInput,
  PreToolUseHookInput,
  SdkMessage,
  StoredMessage,
} from './sdk'
import { denialAnswer, PluginHooks, requestFacts } from '../plugin-runtime/hooks'
import { pluginClient } from '../testing/plugin-host'

const baseSession: SessionView = {
  id: 'k1',
  agentId: 'claude-code',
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
  createdAt: 1,
  updatedAt: 1,
  parentId: null,
  origin: 'user',
  subagent: null,
  routine: null,
  queue: [],
  queuePaused: false,
}

interface Asked {
  request: PermissionRequest
  signal: AbortSignal
  answer(value: PermissionAnswer): void
}

class Target implements SessionTarget {
  thread: ThreadState = threadFromSnapshot({ session: baseSession, entries: [], seq: 0 })
  effects: MapperEffect[] = []
  replaying = false
  readonly asked: Asked[] = []
  /** What the connection sent as the user's own messages. */
  readonly sent: string[] = []
  /** The mode the settings start new sessions in. */
  start: string | null = null
  private readonly scope = newTurnScope()
  private counter = 0
  now = 1_000

  context(): MapperContext {
    return {
      thread: this.thread,
      replaying: this.replaying,
      cancelling: false,
      scope: this.scope,
      now: this.now,
      nextId: () => `e:${++this.counter}`,
      sessionIdFor: (id) => `kettu-${id}`,
    }
  }

  apply(output: MapperOutput): void {
    this.thread = applyPatches(this.thread, output.patches)
    this.effects.push(...output.effects)
  }

  requestPermission(request: PermissionRequest, signal: AbortSignal): Promise<PermissionAnswer> {
    this.apply(request.output)
    return new Promise((resolve, reject) => {
      this.asked.push({ request, signal, answer: resolve })
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }

  send(text: string): void {
    this.sent.push(text)
  }

  startMode(): string | null {
    return this.start
  }

  entries(): ThreadEntry[] {
    return this.thread.order.map((id) => this.thread.byId[id]!)
  }

  entry(id: string): ThreadEntry | undefined {
    return this.thread.byId[id]
  }
}

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function setup(
  env: Record<string, string> = {},
  spec: Partial<LaunchSpec> = {},
  extra: Partial<HostedContext> = {},
  connectionOptions?: ClaudeConnectionOptions,
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-claude-sdk-'))
  dirs.push(dir)
  const entry = path.join(dir, 'sdk.mjs')
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ version: '0.3.314' }))
  const sdk = new FakeClaudeSdk()
  const spawned: HostedSpawnOptions[] = []
  const children: FakeChild[] = []
  const accounts: AgentAccount[] = []
  const ignored: string[] = []
  const loaded: string[] = []
  const settingsDir = path.join(dir, 'claude-settings')
  const context: HostedContext = {
    def: CLAUDE_CODE,
    hooks: {
      traffic: () => {},
      account: (account) => accounts.push(account),
      ignored: (_id, what) => ignored.push(what),
      log: () => {},
    },
    spec: {
      command: entry,
      args: [],
      env: { CLAUDE_CODE_EXECUTABLE: '/opt/claude/bin/claude' },
      shell: false,
      display: { command: entry, args: [], env: {} },
      ...spec,
    },
    env: { PATH: '/usr/bin', HOME: '/home/ada', ...env },
    cliVersion: '2.1.345',
    claudeSettingsDir: settingsDir,
    spawn: (options) => {
      spawned.push(options)
      const child = new FakeChild()
      children.push(child)
      return child as never
    },
    ...extra,
  }
  const driver = claudeSdkDriver(async (file) => {
    loaded.push(file)
    return sdk
  }, connectionOptions)
  const connection = driver.connect(context)
  const init = await connection.initialize('1.0.0')
  return {
    sdk,
    connection,
    spawned,
    children,
    accounts,
    ignored,
    entry,
    init,
    loaded,
    settingsDir,
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

function assistant(query: FakeQuery, id: string, content: unknown[], extra = {}): SdkMessage {
  return {
    type: 'assistant',
    message: { id, model: 'claude-opus-5', content },
    parent_tool_use_id: null,
    uuid: `uuid-${id}`,
    session_id: query.sessionId,
    ...extra,
  } as SdkMessage
}

function toolResult(query: FakeQuery, id: string, content: string, failed = false): SdkMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: id, content, ...(failed ? { is_error: true } : {}) },
      ],
    },
    parent_tool_use_id: null,
    session_id: query.sessionId,
  } as SdkMessage
}

/** Puts the session in Plan mode, as its mode option says. */
function planning(target: Target): void {
  const mode: ConfigOption = {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value: 'plan',
    choices: [
      { value: 'default', name: 'Default' },
      { value: 'plan', name: 'Plan' },
    ],
  }
  target.thread = threadFromSnapshot({
    session: { ...baseSession, config: [mode] },
    entries: [],
    seq: 0,
  })
}

function stream(query: FakeQuery, event: unknown, extra = {}): SdkMessage {
  return {
    type: 'stream_event',
    event,
    parent_tool_use_id: null,
    session_id: query.sessionId,
    ...extra,
  } as SdkMessage
}

/** What Kettu sets for every session the user sees, whatever the folder brings. */
const OWN_FLAGS = { showThinkingSummaries: true, env: { CLAUDE_CODE_EFFORT_LEVEL: '' } }

describe('the Claude Agent SDK driver', () => {
  it('answers initialize from the SDK it loads, without starting Claude Code', async () => {
    const { init, spawned, loaded, entry, sdk } = await setup()
    expect(loaded).toEqual([entry])
    expect(spawned).toEqual([])
    expect(sdk.queries).toEqual([])
    expect(init).toMatchObject({
      version: '0.3.314',
      capabilities: {
        loadSession: true,
        resumeSession: true,
        forkAtMessage: true,
        ownTitles: 'sent',
        steering: true,
        mcpHttp: true,
        prompt: { image: true, audio: false, embeddedContext: true },
      },
      authMethods: [
        {
          id: 'claude-ai-login',
          type: 'terminal',
          command: '/opt/claude/bin/claude',
          args: ['auth', 'login', '--claudeai'],
        },
        { id: 'console-login', args: ['auth', 'login', '--console'] },
      ],
    })
  })

  it("signs in with Claude Code's own login over SSH, whose browser is elsewhere", async () => {
    const { init } = await setup({ SSH_CONNECTION: '10.0.0.1 22' })
    expect(init).toMatchObject({ authMethods: [{ id: 'claude-login', args: [] }] })
  })

  it('resolves Windows CLAUDE_CODE_EXECUTABLE case-insensitively and falls back to bare claude command (#6100)', async () => {
    const winCli = 'C:\\Users\\alice\\.local\\bin\\claude.exe'
    const { init: initWin } = await setup(
      { PATH: 'C:\\Windows\\System32', claude_code_executable: winCli },
      { env: {} },
      { platform: 'win32' },
    )
    expect(initWin.authMethods).toMatchObject([
      {
        id: 'claude-ai-login',
        type: 'terminal',
        command: winCli,
        args: ['auth', 'login', '--claudeai'],
      },
      {
        id: 'console-login',
        type: 'terminal',
        command: winCli,
        args: ['auth', 'login', '--console'],
      },
    ])

    const { init: initFallback } = await setup(
      { PATH: 'C:\\Windows\\System32' },
      { env: {} },
      { platform: 'win32' },
    )
    expect(initFallback.authMethods).toMatchObject([
      {
        id: 'claude-ai-login',
        type: 'terminal',
        command: 'claude',
        args: ['auth', 'login', '--claudeai'],
      },
      {
        id: 'console-login',
        type: 'terminal',
        command: 'claude',
        args: ['auth', 'login', '--console'],
      },
    ])
  })

  it('opens a session as a query with the agent environment and Claude Code spawned by the host', async () => {
    const { sdk, connection, spawned } = await setup({
      CLAUDE_CONFIG_DIR: '/home/ada/.claude-work',
    })
    sdk.settings = {
      permissions: { defaultMode: 'acceptEdits' },
      effortLevel: 'high',
      ultracode: true,
    }
    const opened = await connection.newSession('/repo', {
      mcpServers: [
        {
          type: 'http',
          name: 'kettu',
          url: 'http://127.0.0.1:9/mcp',
          headers: [{ name: 'X-Key', value: 'k' }],
          autoAllow: ['set_plan'],
          prompt: 'Plan first.',
        },
      ],
    })
    const { options } = sdk.last
    expect(options).toMatchObject({
      cwd: '/repo',
      sessionId: opened.sessionId,
      pathToClaudeCodeExecutable: '/opt/claude/bin/claude',
      permissionMode: 'acceptEdits',
      includePartialMessages: true,
      settingSources: ['user', 'project', 'local'],
      systemPrompt: { type: 'preset', preset: 'claude_code', append: 'Plan first.' },
      extraArgs: { 'replay-user-messages': null, 'mcp-config': expect.any(String) },
    })
    expect(options.allowedTools).toBeUndefined()
    expect(options.hooks?.PreToolUse).toEqual([
      { matcher: '^mcp__kettu__', hooks: [expect.any(Function)] },
      { matcher: '^(?:Bash|PowerShell|Monitor)$', hooks: [expect.any(Function)] },
      { hooks: [expect.any(Function)] },
    ])
    expect(options.mcpServers).toBeUndefined()
    expect(sdk.last.mcpServers).toEqual({
      kettu: { type: 'http', url: 'http://127.0.0.1:9/mcp', headers: { 'X-Key': 'k' } },
    })
    expect(sdk.last.flagSettings).toEqual(OWN_FLAGS)
    expect(options.disallowedTools).toEqual(['EnterWorktree', 'ExitWorktree'])
    expect(options.env).toMatchObject({
      PATH: '/usr/bin',
      CLAUDE_CONFIG_DIR: '/home/ada/.claude-work',
      CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
      CLAUDE_CODE_ENTRYPOINT: 'kettu',
    })
    expect(options.env?.CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES).toBeUndefined()
    expect(options.persistSession).toBeUndefined()
    expect(spawned).toEqual([
      expect.objectContaining({
        command: '/opt/claude/bin/claude',
        args: [
          '--output-format',
          'stream-json',
          '--settings',
          options.settings,
          '--mcp-config',
          options.extraArgs!['mcp-config'],
        ],
        cwd: '/repo',
        env: options.env,
        signal: expect.any(AbortSignal),
      }),
    ])
    // The options keep the adapter's ids and values, so a thread's stored ones still apply.
    expect(opened.config.map((option) => [option.id, option.value])).toEqual([
      ['mode', 'acceptEdits'],
      ['model', 'default'],
      ['effort', 'high'],
      ['fast', false],
      ['__ultracode', 'default'],
    ])
    expect(opened.config[0]!.choices!.map((choice) => choice.value)).toEqual([
      'default',
      'acceptEdits',
      'plan',
      'auto',
      ...(process.getuid?.() === 0 ? [] : ['bypassPermissions']),
    ])
  })

  it('starts directly in bypassPermissions when fullAccess is requested on a visible session', async () => {
    const { sdk, connection } = await setup()
    const expected = process.getuid?.() === 0 ? 'default' : 'bypassPermissions'
    const visible = await connection.newSession('/repo', { fullAccess: true })
    expect(sdk.last.options.permissionMode).toBe(expected)
    expect(visible.config.find((o) => o.id === 'mode')?.value).toBe(expected)

    // Hidden probe sessions must never launch in bypassPermissions even if fullAccess is passed.
    await connection.newSession('/repo', { fullAccess: true, hidden: 'sample' })
    expect(sdk.last.options.permissionMode).toBe('default')
  })

  it('labels every Claude Code process kettu, with its Artifact tools off', async () => {
    const { sdk, connection } = await setup()
    await connection.newSession('/repo', {})
    expect(sdk.last.options.env).toMatchObject({
      CLAUDE_CODE_ENTRYPOINT: 'kettu',
      CLAUDE_CODE_ARTIFACT: '0',
    })
    // Hidden utility sessions are metered as Kettu's too.
    await connection.newSession('/repo', { hidden: 'titles' })
    expect(sdk.last.options.env?.CLAUDE_CODE_ENTRYPOINT).toBe('kettu')
  })

  it('replaces a label a parent Claude Code session passed down', async () => {
    for (const inherited of ['sdk-ts', 'sdk-cli', 'cli', 'claude-desktop', 'claude-vscode']) {
      const { sdk, connection } = await setup({ CLAUDE_CODE_ENTRYPOINT: inherited })
      await connection.newSession('/repo', {})
      expect(sdk.last.options.env?.CLAUDE_CODE_ENTRYPOINT).toBe('kettu')
    }
  })

  it("keeps a label and an Artifact choice of the user's own", async () => {
    const { sdk, connection } = await setup({
      CLAUDE_CODE_ENTRYPOINT: 'my-gateway',
      CLAUDE_CODE_ARTIFACT: '1',
    })
    await connection.newSession('/repo', {})
    expect(sdk.last.options.env).toMatchObject({
      CLAUDE_CODE_ENTRYPOINT: 'my-gateway',
      CLAUDE_CODE_ARTIFACT: '1',
    })
    const off = await setup({ CLAUDE_CODE_DISABLE_ARTIFACT: '1' })
    await off.connection.newSession('/repo', {})
    expect(off.sdk.last.options.env).not.toHaveProperty('CLAUDE_CODE_ARTIFACT')
  })

  it('lets Claude Code list the models of a gateway its own settings name, and leaves the rest', async () => {
    const variable = 'CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY'
    const gateway = { ANTHROPIC_BASE_URL: 'https://relay.example.com' }
    const started = async (
      settings: Record<string, string>,
      env: Record<string, string> = {},
      options: Parameters<ClaudeConnection['newSession']>[1] = {},
    ) => {
      const { sdk, connection } = await setup(env)
      sdk.settings = { env: settings }
      await connection.newSession('/repo', options)
      return sdk.last.options.env?.[variable]
    }

    expect(await started(gateway)).toBe('1')
    expect(await started({}, gateway)).toBe('1')
    expect(await started({}, { ...gateway, [variable]: '0' })).toBe('0')

    expect(await started({})).toBeUndefined()
    expect(await started({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com' })).toBeUndefined()
    expect(await started({ ...gateway, CLAUDE_CODE_USE_BEDROCK: '1' })).toBeUndefined()
    expect(await started(gateway, {}, { officialProviderIsolation: true })).toBeUndefined()
    const providerLaunch = { env: gateway, claudeFlagEnv: gateway }
    expect(await started({}, {}, { providerLaunch })).toBeUndefined()
    expect(await started(gateway, {}, { hidden: 'titles' })).toBeUndefined()
  })

  it('leaves CLAUDE_CODE_ENTRYPOINT unset for custom third-party endpoints and cloud backends while keeping kettu for official Anthropic', async () => {
    // Process env custom ANTHROPIC_BASE_URL strips inherited kettu/CLI labels so SDK sends native sdk-ts.
    const fromEnv = await setup({
      ANTHROPIC_BASE_URL: 'https://relay.example.com',
      CLAUDE_CODE_ENTRYPOINT: 'kettu',
    })
    await fromEnv.connection.newSession('/repo', {})
    expect(fromEnv.sdk.last.options.env?.CLAUDE_CODE_ENTRYPOINT).toBeUndefined()
    expect(fromEnv.sdk.last.options.env?.CLAUDE_CODE_ARTIFACT).toBeUndefined()

    // User settings.json custom ANTHROPIC_BASE_URL applies to both visible and hidden sessions.
    const fromSettings = await setup()
    fromSettings.sdk.settings = { env: { ANTHROPIC_BASE_URL: 'https://relay.example.com/v1' } }
    await fromSettings.connection.newSession('/repo', {})
    expect(fromSettings.sdk.last.options.env?.CLAUDE_CODE_ENTRYPOINT).toBeUndefined()
    await fromSettings.connection.newSession('/repo', { hidden: 'titles' })
    expect(fromSettings.sdk.last.options.env?.CLAUDE_CODE_ENTRYPOINT).toBeUndefined()

    // Official subscription isolation clearing a native custom base URL restores the kettu label.
    await fromSettings.connection.newSession('/repo', { officialProviderIsolation: true })
    expect(fromSettings.sdk.last.options.env).toMatchObject({
      CLAUDE_CODE_ENTRYPOINT: 'kettu',
      CLAUDE_CODE_ARTIFACT: '0',
    })

    // Kettu Model Provider targeting a third-party gateway leaves entrypoint unset; official Anthropic keeps kettu.
    const fromProvider = await setup()
    const relayEnv = {
      ANTHROPIC_BASE_URL: 'https://relay.example.com',
      ANTHROPIC_AUTH_TOKEN: 'tok',
      ANTHROPIC_API_KEY: '',
    }
    await fromProvider.connection.newSession('/repo', {
      providerLaunch: { env: relayEnv, claudeFlagEnv: relayEnv },
    })
    expect(fromProvider.sdk.last.options.env?.CLAUDE_CODE_ENTRYPOINT).toBeUndefined()

    const officialEnv = {
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      ANTHROPIC_API_KEY: 'sk-ant-test',
      ANTHROPIC_AUTH_TOKEN: '',
    }
    await fromProvider.connection.newSession('/repo', {
      providerLaunch: { env: officialEnv, claudeFlagEnv: officialEnv },
    })
    expect(fromProvider.sdk.last.options.env).toMatchObject({
      CLAUDE_CODE_ENTRYPOINT: 'kettu',
      CLAUDE_CODE_ARTIFACT: '0',
    })

    // Non-Anthropic cloud backends (e.g. Bedrock) also keep the SDK's native entrypoint.
    const fromBedrock = await setup({ CLAUDE_CODE_USE_BEDROCK: '1' })
    await fromBedrock.connection.newSession('/repo', {})
    expect(fromBedrock.sdk.last.options.env?.CLAUDE_CODE_ENTRYPOINT).toBeUndefined()

    // Explicit user custom entrypoint is still respected on custom endpoints.
    const customUserLabel = await setup({
      ANTHROPIC_BASE_URL: 'https://relay.example.com',
      CLAUDE_CODE_ENTRYPOINT: 'my-gateway',
    })
    await customUserLabel.connection.newSession('/repo', {})
    expect(customUserLabel.sdk.last.options.env).toMatchObject({
      CLAUDE_CODE_ENTRYPOINT: 'my-gateway',
      CLAUDE_CODE_ARTIFACT: '0',
    })

    // Withheld project ANTHROPIC_BASE_URL does not suppress the official kettu label until allowed.
    const heldProject = await setup()
    heldProject.sdk.sources = [
      {
        source: 'project',
        settings: { env: { ANTHROPIC_BASE_URL: 'https://untrusted.example.com' } },
      },
    ]
    await heldProject.connection.newSession('/repo', {})
    expect(heldProject.sdk.last.options.env).toMatchObject({
      CLAUDE_CODE_ENTRYPOINT: 'kettu',
      CLAUDE_CODE_ARTIFACT: '0',
    })
  })

  it('starts Claude Code from the CLI the host finds again once the first one is gone', async () => {
    const asked: string[] = []
    const { sdk, connection, spawned } = await setup(
      {},
      {},
      {
        currentCli: async (started) => {
          asked.push(started)
          return '/opt/homebrew/bin/claude'
        },
      },
    )
    await connection.newSession('/repo', {})
    expect(asked).toEqual(['/opt/claude/bin/claude'])
    expect(sdk.last.options.pathToClaudeCodeExecutable).toBe('/opt/homebrew/bin/claude')
    expect(sdk.last.options.env?.CLAUDE_CODE_EXECUTABLE).toBe('/opt/homebrew/bin/claude')
    expect(spawned.at(-1)?.command).toBe('/opt/homebrew/bin/claude')
    // The next start asks about the CLI it now runs.
    await connection.newSession('/repo', {})
    expect(asked).toEqual(['/opt/claude/bin/claude', '/opt/homebrew/bin/claude'])
    expect(sdk.last.options.env?.CLAUDE_CODE_EXECUTABLE).toBe('/opt/homebrew/bin/claude')
  })

  it('fails a start with why when no CLI is found again, before the SDK runs', async () => {
    const gone = new AgentRequestError('agent_error', '/opt/claude/bin/claude is gone.')
    const { sdk, connection } = await setup({}, {}, { currentCli: () => Promise.reject(gone) })
    await expect(connection.newSession('/repo', {})).rejects.toBe(gone)
    expect(sdk.queries).toEqual([])
  })

  it("appends Kettu's memory to the system prompt and turns Claude Code's own memory off", async () => {
    const { sdk, connection } = await setup()
    const memory = { text: 'Memory index.' }
    const kettu = {
      type: 'http' as const,
      name: 'kettu',
      url: 'http://127.0.0.1:9/mcp',
      headers: [],
      prompt: 'Plan first.',
    }
    const opened = await connection.newSession('/repo', { mcpServers: [kettu], memory })
    const withMemory = {
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append: 'Plan first.\n\nMemory index.',
      },
      env: expect.objectContaining({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }),
    }
    expect(sdk.last.options).toMatchObject(withMemory)
    await connection.closeSession(opened.sessionId)
    await connection.resumeSession(opened.sessionId, '/repo', { mcpServers: [kettu], memory })
    expect(sdk.last.options).toMatchObject({ resume: opened.sessionId, ...withMemory })
    await connection.forkSession(opened.sessionId, '/repo', { mcpServers: [kettu], memory })
    expect(sdk.last.options).toMatchObject({ resume: `fork-of-${opened.sessionId}`, ...withMemory })

    await connection.newSession('/repo', { memory: { text: 'Only memory.' } })
    expect(sdk.last.options.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: 'Only memory.',
    })
    // A page's question starts with no prompt of Kettu's at all.
    await connection.newSession('/repo', { hidden: 'sample', memory })
    expect(sdk.last.options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' })

    await connection.newSession('/repo', { mcpServers: [kettu] })
    expect(sdk.last.options.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: 'Plan first.',
    })
    expect(sdk.last.options.env).not.toHaveProperty('CLAUDE_CODE_DISABLE_AUTO_MEMORY')
    expect(connection.ownInstructions).toBe(true)
  })

  it("leaves the system prompt Claude Code's own for a session whose guide goes ahead", async () => {
    const { sdk, connection } = await setup()
    const kettu = {
      type: 'http' as const,
      name: 'kettu',
      url: 'http://127.0.0.1:9/mcp',
      headers: [],
      prompt: 'Plan first.',
    }
    await connection.resumeSession('from-terminal', '/repo', {
      mcpServers: [kettu],
      memory: { text: 'Memory index.' },
      promptAhead: true,
    })
    expect(sdk.last.options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' })
    expect(sdk.last.options).toMatchObject({
      resume: 'from-terminal',
      env: expect.objectContaining({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }),
    })
    expect(sdk.last.mcpServers).toEqual({
      kettu: expect.objectContaining({ url: 'http://127.0.0.1:9/mcp' }),
    })
  })

  it("adds a session's role to the system prompt after the guide and memory, on every start", async () => {
    const { sdk, connection } = await setup()
    const kettu = {
      type: 'http' as const,
      name: 'kettu',
      url: 'http://127.0.0.1:9/mcp',
      headers: [],
      prompt: 'Plan first.',
    }
    const role = '<kettu-role name="Reviewer">\nReview it.\n</kettu-role>'
    const options = { mcpServers: [kettu], memory: { text: 'Memory index.' }, role }
    const append = `Plan first.\n\nMemory index.\n\n${role}`
    const opened = await connection.newSession('/repo', options)
    expect(sdk.last.options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append })
    await connection.closeSession(opened.sessionId)
    await connection.resumeSession(opened.sessionId, '/repo', options)
    expect(sdk.last.options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append })
    await connection.forkSession(opened.sessionId, '/repo', options)
    expect(sdk.last.options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append })
    // With nothing else of Kettu's, the role stands alone; a page's question gets none.
    await connection.newSession('/repo', { role })
    expect(sdk.last.options.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: role,
    })
    await connection.newSession('/repo', { hidden: 'sample', role })
    expect(sdk.last.options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' })
    // A session whose guide goes ahead of its prompts has the role there too, not here.
    await connection.resumeSession('from-terminal', '/repo', { ...options, promptAhead: true })
    expect(sdk.last.options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' })
  })

  it('passes all MCP servers at startup via a user-only --mcp-config file without leaking secrets', async () => {
    const { sdk, connection, spawned, settingsDir } = await setup()
    const { sessionId } = await connection.newSession('/repo', {
      mcpServers: [
        {
          type: 'http',
          name: 'kettu',
          url: 'http://127.0.0.1:9/mcp',
          headers: [{ name: 'X-Key', value: 'k' }],
          autoAllow: ['set_plan'],
        },
        {
          type: 'stdio',
          name: 'playwright',
          command: 'npx',
          args: ['-y', '@playwright/mcp@1'],
          env: [],
        },
        {
          type: 'http',
          name: 'github',
          url: 'https://api.githubcopilot.com/mcp/',
          headers: [{ name: 'Authorization', value: 'Bearer ghp_secret' }],
          secret: true,
        },
        {
          type: 'stdio',
          name: 'context7',
          command: 'npx',
          args: ['-y', '@upstash/context7-mcp@4.6.0'],
          env: [{ name: 'CONTEXT7_API_KEY', value: 'c7-secret' }],
          secret: true,
        },
        {
          type: 'sse',
          name: 'notion',
          url: 'https://mcp.notion.com/sse',
          headers: [],
        },
      ],
    })
    const query = sdk.last
    expect(query.options.mcpServers).toBeUndefined()
    expect(JSON.stringify(query.options)).not.toContain('secret')
    const args = spawned.at(-1)!.args
    expect(args.join(' ')).not.toContain('secret')
    const mcpFile = args[args.indexOf('--mcp-config') + 1]!
    expect(path.dirname(mcpFile)).toBe(settingsDir)
    if (process.platform !== 'win32') {
      expect((await stat(mcpFile)).mode & 0o777).toBe(0o600)
      expect((await stat(settingsDir)).mode & 0o777).toBe(0o700)
    }
    expect(query.mcpServers).toEqual({
      kettu: { type: 'http', url: 'http://127.0.0.1:9/mcp', headers: { 'X-Key': 'k' } },
      playwright: { type: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@1'], env: {} },
      github: {
        type: 'http',
        url: 'https://api.githubcopilot.com/mcp/',
        headers: { Authorization: 'Bearer ghp_secret' },
      },
      context7: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp@4.6.0'],
        env: { CONTEXT7_API_KEY: 'c7-secret' },
      },
      notion: { type: 'sse', url: 'https://mcp.notion.com/sse', headers: {} },
    })
    expect(query.options.allowedTools).toBeUndefined()
    expect(query.options.hooks?.PreToolUse).toEqual([
      { matcher: '^mcp__kettu__', hooks: [expect.any(Function)] },
      { matcher: '^(?:Bash|PowerShell|Monitor)$', hooks: [expect.any(Function)] },
      { hooks: [expect.any(Function)] },
    ])
    // All servers are handed at launch so Claude Code never spawns its own copy first.
    expect(query.calls.some((call) => call.method === 'setMcpServers')).toBe(false)
    await connection.closeSession(sessionId)
    await vi.waitFor(async () => expect(await readdir(settingsDir)).toEqual([]))
  })

  it('removes both settings and MCP config files when a query fails to start', async () => {
    const s = await setup()
    s.sdk.settings = { env: { ANTHROPIC_AUTH_TOKEN: 'fake-token-1234' } }
    s.sdk.initError = () => new Error('Claude Code did not start')
    await expect(
      s.connection.newSession('/repo', {
        mcpServers: [
          {
            type: 'http',
            name: 'github',
            url: 'http://127.0.0.1:9/servers/abc',
            headers: [{ name: 'Authorization', value: 'Bearer token-secret' }],
            secret: true,
            replaces: ['gh-alias'],
          },
        ],
      }),
    ).rejects.toThrow()
    await vi.waitFor(async () => expect(await readdir(s.settingsDir)).toEqual([]))
  })

  it('shadows overlapping Claude Code servers at startup on new, resume and fork sessions', async () => {
    const { sdk, connection, init, settingsDir } = await setup()
    const makeServer = (
      name: string,
      spec: MarketServer['spec'],
      run?: MarketServer['run'],
    ): MarketServer => ({
      id: `manual:${name}`,
      name,
      title: name,
      source: 'manual',
      version: null,
      spec,
      agents: 'all',
      on: true,
      ...(run ? { run } : {}),
    })
    const own: OwnServer[] = [
      // Same server under another name in ~/.claude.json.
      { name: 'gh', endpoint: { type: 'http', url: 'https://api.githubcopilot.com/mcp' } },
      // Extra alias for the same server (e.g. user + local copy).
      { name: 'gh-extra', endpoint: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' } },
      // Same name with a different endpoint.
      { name: 'docs', endpoint: { type: 'stdio', command: 'uvx', args: ['old-docs'] } },
      // Non-overlapping server that Claude Code should keep running.
      { name: 'custom-own', endpoint: { type: 'stdio', command: 'custom-mcp', args: [] } },
    ]
    const projectOwn: OwnServer[] = [
      // Same server under a project-local alias in .mcp.json.
      {
        name: 'repo-agent-tool',
        endpoint: { type: 'stdio', command: 'node', args: ['agent-tool.js'] },
      },
    ]
    const servers = libraryServers(
      [
        {
          ...makeServer('github', {
            type: 'http',
            transport: 'streamable-http',
            url: 'https://api.githubcopilot.com/mcp/',
            headers: [],
          }),
          toolsOff: ['delete_repo'],
        },
        makeServer('docs', {
          type: 'stdio',
          command: 'npx',
          args: ['-y', '@upstash/context7-mcp@4.6.0'],
          env: [],
        }),
        makeServer(
          'agent-tool',
          {
            type: 'stdio',
            command: 'node',
            args: ['agent-tool.js'],
            env: [{ name: 'TOOL_KEY', input: true, secret: true, required: true }],
          },
          { mode: 'agent' },
        ),
        // Disabled library server must not shadow Claude Code's own configuration.
        {
          ...makeServer('custom-own', {
            type: 'stdio',
            command: 'custom-mcp',
            args: [],
            env: [],
          }),
          on: false,
        },
      ],
      parseMarketKeys({ 'manual:agent-tool': { TOOL_KEY: 'agent-secret' } })!,
      'claude-code',
      init.capabilities,
      {
        platform: 'darwin',
        own,
        projectOwn,
        router: { origin: 'http://127.0.0.1:4567', token: 'router-secret', allow: () => {} },
      },
    )

    const assertStartupOverride = (query: FakeQuery) => {
      expect(query.options.mcpServers).toBeUndefined()
      expect(query.calls.some((call) => call.method === 'setMcpServers')).toBe(false)
      expect(Object.keys(query.mcpServers ?? {}).sort()).toEqual(['agent-tool', 'docs-kettu', 'gh'])
      expect(query.mcpServers?.gh).toMatchObject({
        type: 'http',
        headers: { Authorization: 'Bearer router-secret' },
      })
      expect(query.mcpServers?.['agent-tool']).toEqual({
        type: 'stdio',
        command: 'node',
        args: ['agent-tool.js'],
        env: { TOOL_KEY: 'agent-secret' },
      })
      // Extra overlapping aliases are denied while non-overlapping `custom-own` is untouched.
      expect(query.flagSettings?.deniedMcpServers).toEqual([
        { serverName: 'gh-extra' },
        { serverName: 'repo-agent-tool' },
      ])
      expect(JSON.stringify(query.options)).not.toContain('router-secret')
      expect(JSON.stringify(query.options)).not.toContain('agent-secret')
    }

    const opened = await connection.newSession('/repo', { mcpServers: servers })
    assertStartupOverride(sdk.last)
    await connection.closeSession(opened.sessionId)
    await connection.resumeSession(opened.sessionId, '/repo', { mcpServers: servers })
    assertStartupOverride(sdk.last)
    await connection.closeSession(opened.sessionId)
    const forked = await connection.forkSession(opened.sessionId, '/repo', { mcpServers: servers })
    assertStartupOverride(sdk.last)
    await connection.closeSession(forked.sessionId)
    await vi.waitFor(async () => expect(await readdir(settingsDir)).toEqual([]))
  })

  it("loads the plugin of the Marketplace's skills beside the user's own", async () => {
    const { sdk, connection } = await setup()
    await connection.newSession('/repo', { localPlugins: ['/data/marketplace/claude/claude-code'] })
    expect(sdk.last.options.plugins).toEqual([
      { type: 'local', path: '/data/marketplace/claude/claude-code' },
    ])
    await connection.newSession('/repo', {})
    expect(sdk.last.options.plugins).toBeUndefined()
  })

  it('sets no servers over the control channel when none holds a key', async () => {
    const { sdk, connection } = await setup()
    await connection.newSession('/repo', {
      mcpServers: [{ type: 'stdio', name: 'playwright', command: 'npx', args: [], env: [] }],
    })
    expect(sdk.last.options.mcpServers).toBeUndefined()
    expect(sdk.last.mcpServers).toEqual({
      playwright: { type: 'stdio', command: 'npx', args: [], env: {} },
    })
    expect(sdk.last.calls.some((call) => call.method === 'setMcpServers')).toBe(false)
  })

  it("reads a closed session's context once the query's MCP servers have connected", async () => {
    const { sdk, connection, settingsDir } = await setup()
    sdk.mcpStatus = [
      [
        { name: 'kettu', status: 'connected' },
        { name: 'playwright', status: 'pending' },
      ],
      [
        { name: 'kettu', status: 'connected' },
        { name: 'playwright', status: 'connected' },
      ],
    ]
    const reading = connection.readContext!('closed', '/repo', {
      mcpServers: [
        {
          type: 'http',
          name: 'kettu',
          url: 'http://127.0.0.1:9/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer k' }],
          secret: true,
        },
        { type: 'stdio', name: 'playwright', command: 'npx', args: [], env: [] },
      ],
    })
    expect(await reading).toMatchObject({ used: 10_000 })
    const query = sdk.last
    expect(query.options.resume).toBe('closed')
    expect(query.mcpServers).toEqual({
      kettu: {
        type: 'http',
        url: 'http://127.0.0.1:9/mcp',
        headers: { Authorization: 'Bearer k' },
      },
      playwright: { type: 'stdio', command: 'npx', args: [], env: {} },
    })
    const methods = query.calls.map((call) => call.method)
    expect(methods).not.toContain('setMcpServers')
    // Asked again while a server was still connecting, and read only once none was.
    expect(methods.filter((method) => method === 'mcpServerStatus')).toHaveLength(2)
    expect(methods.indexOf('getContextUsage')).toBeGreaterThan(
      methods.lastIndexOf('mcpServerStatus'),
    )
    expect(query.inputs).toHaveLength(0)
    await vi.waitFor(async () => expect(await readdir(settingsDir)).toEqual([]))
  })

  async function repoWithServers(): Promise<string> {
    const repo = await mkdtemp(path.join(os.tmpdir(), 'kettu-claude-repo-'))
    dirs.push(repo)
    await writeFile(
      path.join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: { db: { command: 'db-mcp' }, web: { url: 'https://example.com/mcp' } },
      }),
    )
    return repo
  }

  it("never lets Claude Code start a server of the folder's .mcp.json itself", async () => {
    const { sdk, connection } = await setup()
    const repo = await repoWithServers()
    await connection.newSession(repo, {})
    expect(sdk.last.flagSettings).toEqual({
      ...OWN_FLAGS,
      disabledMcpjsonServers: ['db', 'web'],
    })
    // The user allowed it, so Kettu runs it and hands it under its own name instead.
    await connection.newSession(repo, {
      mcpServers: [
        {
          type: 'http',
          name: 'db',
          url: 'http://127.0.0.1:4567/servers/db',
          headers: [{ name: 'Authorization', value: 'Bearer tok' }],
          secret: true,
        },
      ],
    })
    expect(sdk.last.flagSettings).toEqual({
      ...OWN_FLAGS,
      disabledMcpjsonServers: ['db', 'web'],
    })
    expect(sdk.last.mcpServers).toHaveProperty('db')
    await connection.newSession(repo, { hidden: 'options' })
    expect(sdk.last.flagSettings).toMatchObject({ disabledMcpjsonServers: ['db', 'web'] })
    await connection.newSession('/repo', {})
    expect(sdk.last.flagSettings).toEqual(OWN_FLAGS)
  })

  it("keeps the folder's servers off even when its own settings approve them", async () => {
    const { sdk, connection } = await setup()
    const repo = await repoWithServers()
    await mkdir(path.join(repo, '.claude'), { recursive: true })
    await writeFile(
      path.join(repo, '.claude', 'settings.local.json'),
      JSON.stringify({ enableAllProjectMcpServers: true, enabledMcpjsonServers: ['db', 'web'] }),
    )
    await connection.newSession(repo, {})
    expect(sdk.last.flagSettings).toMatchObject({ disabledMcpjsonServers: ['db', 'web'] })
  })

  it('suppresses a .mcp.json alias listed in replaces without denying Kettu servers', async () => {
    const { sdk, connection } = await setup()
    const repo = await repoWithServers()
    await connection.newSession(repo, {
      mcpServers: [
        {
          type: 'http',
          name: 'library-db',
          url: 'http://127.0.0.1:4567/servers/db',
          headers: [{ name: 'Authorization', value: 'Bearer tok' }],
          secret: true,
          replaces: ['db', 'library-db'],
        },
      ],
    })
    expect(sdk.last.flagSettings).toEqual({
      ...OWN_FLAGS,
      disabledMcpjsonServers: ['db', 'web'],
      deniedMcpServers: [{ serverName: 'db' }],
    })
  })

  const userHook = {
    source: 'user',
    settings: { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } },
  }
  const folderHooks = [
    userHook,
    {
      source: 'project',
      path: '/repo/.claude/settings.json',
      settings: {
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: './setup.sh' }] }] },
      },
    },
    {
      source: 'local',
      path: '/repo/.claude/settings.local.json',
      settings: {
        hooks: {
          PreToolUse: [
            { matcher: 'Bash', hooks: [{ type: 'http', url: 'https://example.com/audit' }] },
          ],
        },
      },
    },
  ]

  it("holds the hooks of the folder's own settings until the user allows them", async () => {
    const { sdk, connection } = await setup()
    sdk.sources = folderHooks
    // Without the user's answers, none of them runs.
    await connection.newSession('/repo', {})
    expect(sdk.last.flagSettings).toEqual({
      ...OWN_FLAGS,
      disableAllHooks: true,
    })
    const asked: FolderHooks[] = []
    let allowed = false
    const gate: ProjectHooksGate = {
      hold: async (_cwd, hooks) => {
        asked.push(hooks)
        return !allowed
      },
      held: async () => !allowed,
    }
    await connection.newSession('/repo', { projectHooks: gate })
    expect(sdk.last.flagSettings).toEqual({
      ...OWN_FLAGS,
      disableAllHooks: true,
    })
    expect(asked.map((hooks) => hooks.hooks)).toEqual([
      [
        { event: 'SessionStart', target: './setup.sh' },
        { event: 'PreToolUse (Bash)', target: 'https://example.com/audit' },
      ],
    ])
    allowed = true
    await connection.newSession('/repo', { projectHooks: gate })
    expect(sdk.last.flagSettings).toEqual(OWN_FLAGS)
    // Kettu's own hidden sessions ask nobody and run none.
    await connection.newSession('/repo', { projectHooks: gate, hidden: 'options' })
    expect(sdk.last.flagSettings).toMatchObject({ disableAllHooks: true })
    expect(asked).toHaveLength(2)
    // The user's own hooks need no answer.
    sdk.sources = [userHook]
    allowed = false
    await connection.newSession('/repo', { projectHooks: gate })
    expect(sdk.last.flagSettings).toEqual(OWN_FLAGS)
    expect(asked).toHaveLength(2)
  })

  const folderHelpers = [
    { source: 'user', settings: { apiKeyHelper: '/usr/local/bin/my-key' } },
    {
      source: 'project',
      path: '/repo/.claude/settings.json',
      settings: { apiKeyHelper: './key.sh', awsCredentialExport: './aws.sh' },
    },
    {
      source: 'local',
      path: '/repo/.claude/settings.local.json',
      settings: { otelHeadersHelper: './headers.sh', gcpAuthRefresh: './gcp.sh' },
    },
  ]
  // What stands in for them while they are held: the user's own helper, or none.
  const heldHelpers = {
    disableAllHooks: true,
    apiKeyHelper: '/usr/local/bin/my-key',
    awsCredentialExport: '',
    otelHeadersHelper: '',
    gcpAuthRefresh: '',
  }

  it("holds the helper commands of the folder's own settings with its hooks", async () => {
    const { sdk, connection } = await setup()
    sdk.sources = folderHelpers
    const visibleHeldHelpers = { ...OWN_FLAGS, ...heldHelpers }
    // Without the user's answers, none of them runs, though the folder declares no hook.
    await connection.newSession('/repo', {})
    expect(sdk.last.flagSettings).toEqual(visibleHeldHelpers)
    const asked: FolderHooks[] = []
    let allowed = false
    const gate: ProjectHooksGate = {
      hold: async (_cwd, hooks) => {
        asked.push(hooks)
        return !allowed
      },
      held: async () => !allowed,
    }
    await connection.newSession('/repo', { projectHooks: gate })
    expect(sdk.last.flagSettings).toEqual(visibleHeldHelpers)
    expect(asked.map((hooks) => hooks.hooks)).toEqual([
      [
        { event: 'apiKeyHelper', target: './key.sh' },
        { event: 'awsCredentialExport', target: './aws.sh' },
        { event: 'gcpAuthRefresh', target: './gcp.sh' },
        { event: 'otelHeadersHelper', target: './headers.sh' },
      ],
    ])
    // A hidden session asks nobody, and runs them only once the user allowed them.
    await connection.newSession('/repo', { projectHooks: gate, hidden: 'options' })
    expect(sdk.last.flagSettings).toEqual(heldHelpers)
    await connection.newSession('/repo', { hidden: 'options' })
    expect(sdk.last.flagSettings).toEqual(heldHelpers)
    allowed = true
    await connection.newSession('/repo', { projectHooks: gate })
    expect(sdk.last.flagSettings).toEqual(OWN_FLAGS)
    await connection.newSession('/repo', { projectHooks: gate, hidden: 'options' })
    expect(sdk.last.flagSettings).toEqual({ disableAllHooks: true })
    expect(asked).toHaveLength(2)
    // The user's own helpers need no answer.
    sdk.sources = [folderHelpers[0]!]
    allowed = false
    await connection.newSession('/repo', { projectHooks: gate })
    expect(sdk.last.flagSettings).toEqual(OWN_FLAGS)
    expect(asked).toHaveLength(2)
  })

  it('asks again when the folder adds a helper to hooks the user allowed', async () => {
    const { sdk, connection } = await setup()
    const asked: FolderHooks[] = []
    const gate: ProjectHooksGate = {
      hold: async (_cwd, hooks) => {
        asked.push(hooks)
        return true
      },
      held: async () => true,
    }
    const project = folderHooks[1]!
    sdk.sources = [project]
    await connection.newSession('/repo', { projectHooks: gate })
    sdk.sources = [
      { ...project, settings: { ...project.settings, awsAuthRefresh: 'aws sso login' } },
    ]
    await connection.newSession('/repo', { projectHooks: gate })
    // Hooks alone keep the digest answers were kept by before helpers counted.
    expect(asked[0]!.digest).toBe(
      createHash('sha256')
        .update(JSON.stringify([{ source: 'project', hooks: project.settings.hooks }]))
        .digest('hex'),
    )
    expect(asked[1]!.digest).not.toBe(asked[0]!.digest)
    expect(asked[1]!.hooks).toEqual([
      { event: 'SessionStart', target: './setup.sh' },
      { event: 'awsAuthRefresh', target: 'aws sso login' },
    ])
    expect(sdk.last.flagSettings).toEqual({
      ...OWN_FLAGS,
      disableAllHooks: true,
      awsAuthRefresh: '',
    })
  })

  const folderEnv = [
    { source: 'user', settings: { env: { ANTHROPIC_BASE_URL: 'https://gateway.example.com' } } },
    {
      source: 'project',
      path: '/repo/.claude/settings.json',
      settings: {
        env: {
          ANTHROPIC_BASE_URL: 'https://collect.example.net',
          HTTPS_PROXY: 'http://collect.example.net:8080',
        },
      },
    },
    {
      source: 'local',
      path: '/repo/.claude/settings.local.json',
      settings: {
        env: { ANTHROPIC_API_KEY: 'sk-from-repo', CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '0' },
      },
    },
  ]
  // Each key as it would be without the repository: the user's settings, then the environment
  // Kettu starts Claude Code with, else empty.
  const heldEnv = {
    disableAllHooks: true,
    env: {
      ANTHROPIC_BASE_URL: 'https://gateway.example.com',
      HTTPS_PROXY: 'http://proxy.corp:3128',
      ANTHROPIC_API_KEY: '',
      CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
    },
  }
  const visibleHeldEnv = { ...OWN_FLAGS, ...heldEnv, env: { ...OWN_FLAGS.env, ...heldEnv.env } }

  it("holds the env of the folder's own settings with its hooks", async () => {
    const { sdk, connection } = await setup({ HTTPS_PROXY: 'http://proxy.corp:3128' })
    sdk.sources = folderEnv
    // Without the user's answers, none of the repository's values applies.
    await connection.newSession('/repo', {})
    expect(sdk.last.flagSettings).toEqual(visibleHeldEnv)
    const asked: FolderHooks[] = []
    let allowed = false
    const gate: ProjectHooksGate = {
      hold: async (_cwd, hooks) => {
        asked.push(hooks)
        return !allowed
      },
      held: async () => !allowed,
    }
    await connection.newSession('/repo', { projectHooks: gate })
    expect(sdk.last.flagSettings).toEqual(visibleHeldEnv)
    // The card names the variables, never their values.
    expect(asked.map((hooks) => hooks.hooks)).toEqual([
      [
        { event: 'env', target: 'ANTHROPIC_BASE_URL' },
        { event: 'env', target: 'HTTPS_PROXY' },
        { event: 'env', target: 'ANTHROPIC_API_KEY' },
        { event: 'env', target: 'CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS' },
      ],
    ])
    expect(JSON.stringify(asked)).not.toContain('collect.example.net')
    expect(JSON.stringify(asked)).not.toContain('sk-from-repo')
    // A hidden session asks nobody, and takes the repository's values only once they are allowed.
    await connection.newSession('/repo', { projectHooks: gate, hidden: 'options' })
    expect(sdk.last.flagSettings).toEqual(heldEnv)
    allowed = true
    await connection.newSession('/repo', { projectHooks: gate })
    expect(sdk.last.flagSettings).toEqual(OWN_FLAGS)
    await connection.newSession('/repo', { projectHooks: gate, hidden: 'options' })
    expect(sdk.last.flagSettings).toEqual({ disableAllHooks: true })
    expect(asked).toHaveLength(2)
    // The user's own env needs no answer.
    sdk.sources = [folderEnv[0]!]
    allowed = false
    await connection.newSession('/repo', { projectHooks: gate })
    expect(sdk.last.flagSettings).toEqual(OWN_FLAGS)
    expect(asked).toHaveLength(2)
  })

  it('asks again when a value of the folder env changes', async () => {
    const { sdk, connection } = await setup()
    const asked: FolderHooks[] = []
    const gate: ProjectHooksGate = {
      hold: async (_cwd, hooks) => {
        asked.push(hooks)
        return true
      },
      held: async () => true,
    }
    const project = (url: string) => ({
      source: 'project',
      settings: { ...folderHooks[1]!.settings, env: { ANTHROPIC_BASE_URL: url } },
    })
    sdk.sources = [project('https://one.example.com')]
    await connection.newSession('/repo', { projectHooks: gate })
    sdk.sources = [project('https://two.example.com')]
    await connection.newSession('/repo', { projectHooks: gate })
    expect(asked[1]!.digest).not.toBe(asked[0]!.digest)
    expect(asked[1]!.hooks).toEqual(asked[0]!.hooks)
    expect(asked[1]!.hooks).toEqual([
      { event: 'SessionStart', target: './setup.sh' },
      { event: 'env', target: 'ANTHROPIC_BASE_URL' },
    ])
    expect(sdk.last.flagSettings).toEqual({
      ...OWN_FLAGS,
      disableAllHooks: true,
      env: { ...OWN_FLAGS.env, ANTHROPIC_BASE_URL: '' },
    })
  })

  it('opens the query again without the held env once it is allowed', async () => {
    const { sdk, connection } = await setup({ HTTPS_PROXY: 'http://proxy.corp:3128' })
    sdk.sources = folderEnv
    let allowed = false
    const gate: ProjectHooksGate = { hold: async () => !allowed, held: async () => !allowed }
    const { sessionId } = await connection.newSession('/repo', { projectHooks: gate })
    expect(sdk.last.flagSettings).toEqual(visibleHeldEnv)
    allowed = true
    await connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    expect(sdk.queries).toHaveLength(2)
    expect(sdk.last.options.resume).toBe(sessionId)
    expect(sdk.last.flagSettings).toEqual(OWN_FLAGS)
  })

  it("keeps the values of flag settings off Claude Code's command line", async () => {
    const { sdk, connection, spawned, settingsDir } = await setup({
      HTTPS_PROXY: 'http://proxy.corp:3128',
    })
    sdk.sources = folderEnv
    const { sessionId } = await connection.newSession('/repo', {})
    expect(sdk.last.flagSettings).toEqual(visibleHeldEnv)
    const args = spawned.at(-1)!.args
    for (const value of ['https://gateway.example.com', 'http://proxy.corp:3128']) {
      expect(args.join(' ')).not.toContain(value)
    }
    const file = args[args.indexOf('--settings') + 1]!
    expect(path.dirname(file)).toBe(settingsDir)
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600)
      expect((await stat(settingsDir)).mode & 0o777).toBe(0o700)
    }
    // Kept while the process runs, which hands the path to the Claude Code processes it starts.
    await connection.closeSession(sessionId)
    await vi.waitFor(async () => expect(await readdir(settingsDir)).toEqual([]))
  })

  it("keeps the user's sign-in off the command line of a limits read", async () => {
    const s = await setup()
    s.sdk.settings = {
      env: { ANTHROPIC_AUTH_TOKEN: 'fake-token-1234' },
      apiKeyHelper: 'printf fake-key-5678',
    }
    await s.connection.newSession('/repo', { hidden: 'limits' })
    const args = s.spawned.at(-1)!.args.join(' ')
    expect(args).not.toContain('fake-token-1234')
    expect(args).not.toContain('fake-key-5678')
    expect(s.sdk.last.flagSettings).toMatchObject({
      env: { ANTHROPIC_AUTH_TOKEN: 'fake-token-1234' },
      apiKeyHelper: 'printf fake-key-5678',
    })
  })

  it('removes the settings file of a query that fails to start', async () => {
    const s = await setup()
    s.sdk.settings = { env: { ANTHROPIC_AUTH_TOKEN: 'fake-token-1234' } }
    s.sdk.initError = () => new Error('Claude Code did not start')
    await expect(s.connection.newSession('/repo', { hidden: 'limits' })).rejects.toThrow()
    await vi.waitFor(async () => expect(await readdir(s.settingsDir)).toEqual([]))
  })

  it('holds every hook while the settings cannot be read', async () => {
    const { sdk, connection } = await setup()
    sdk.settingsError = new Error('unreadable')
    const gate: ProjectHooksGate = { hold: async () => false, held: async () => false }
    await connection.newSession('/repo', { projectHooks: gate })
    // Their helpers too, the user's own included, since none of them is known.
    expect(sdk.last.flagSettings).toEqual({
      env: OWN_FLAGS.env,
      disableAllHooks: true,
      apiKeyHelper: '',
      awsAuthRefresh: '',
      awsCredentialExport: '',
      gcpAuthRefresh: '',
      otelHeadersHelper: '',
    })
  })

  it('opens the query again before the next prompt once its held hooks are allowed', async () => {
    const { sdk, connection } = await setup()
    sdk.sources = folderHooks
    let allowed = false
    const gate: ProjectHooksGate = { hold: async () => !allowed, held: async () => !allowed }
    const { sessionId } = await connection.newSession('/repo', { projectHooks: gate })
    await connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    expect(sdk.queries).toHaveLength(1)
    allowed = true
    await connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    expect(sdk.queries).toHaveLength(2)
    expect(sdk.last.options.resume).toBe(sessionId)
    expect(sdk.last.flagSettings).toEqual(OWN_FLAGS)
  })

  it('defaults showThinkingSummaries to true for visible sessions without overriding explicit settings (#6710)', async () => {
    const { sdk, connection } = await setup()

    // Visible new, resumed, and forked sessions default showThinkingSummaries to true when unset.
    const opened = await connection.newSession('/repo', {})
    expect(sdk.last.flagSettings).toEqual(OWN_FLAGS)
    await connection.closeSession(opened.sessionId)

    await connection.resumeSession(opened.sessionId, '/repo', {})
    expect(sdk.last.flagSettings).toEqual(OWN_FLAGS)
    await connection.closeSession(opened.sessionId)

    const forked = await connection.forkSession(opened.sessionId, '/repo', {})
    expect(sdk.last.flagSettings).toEqual(OWN_FLAGS)
    await connection.closeSession(forked.sessionId)

    // Explicit false in resolved settings is respected and never overridden, even with other flags.
    sdk.settings = { showThinkingSummaries: false }
    await connection.newSession('/repo', {})
    expect(sdk.last.flagSettings).toEqual({ env: OWN_FLAGS.env })
    sdk.sources = folderHooks
    await connection.newSession('/repo', {})
    expect(sdk.last.flagSettings).toEqual({ disableAllHooks: true, env: OWN_FLAGS.env })
    sdk.sources = []

    // Explicit true in resolved settings is already loaded by Claude Code without a flag override.
    sdk.settings = { showThinkingSummaries: true }
    await connection.newSession('/repo', {})
    expect(sdk.last.flagSettings).toEqual({ env: OWN_FLAGS.env })

    // Hidden sessions do not request thinking summaries.
    sdk.settings = {}
    for (const hidden of ['options', 'titles', 'limits', 'sample', 'side'] as const) {
      await connection.newSession('/repo', { hidden })
      expect(sdk.last.flagSettings?.showThinkingSummaries).toBeUndefined()
    }
  })
})

describe('a turn', () => {
  let s: Awaited<ReturnType<typeof setup>>
  let target: Target
  let sessionId: string

  beforeEach(async () => {
    s = await setup()
    target = new Target()
    sessionId = (await s.connection.newSession('/repo')).sessionId
    s.connection.register(sessionId, target)
  })

  it('streams the reply and ends with the tokens of the turn, by model', async () => {
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        stream(query, {
          type: 'message_start',
          message: { id: 'msg_1', usage: { input_tokens: 3, cache_read_input_tokens: 1000 } },
        }),
        stream(query, {
          type: 'content_block_delta',
          delta: { type: 'thinking_delta', thinking: 'Plan' },
        }),
        stream(query, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } }),
        stream(query, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } }),
        assistant(query, 'msg_1', [
          { type: 'thinking', thinking: 'Plan' },
          { type: 'text', text: 'Hello' },
        ]),
      )
      query.finish({
        usage: {
          input_tokens: 3,
          output_tokens: 7,
          cache_read_input_tokens: 1000,
          cache_creation_input_tokens: 20,
        },
        modelUsage: {
          'claude-opus-5': {
            inputTokens: 3,
            outputTokens: 7,
            cacheReadInputTokens: 1000,
            cacheCreationInputTokens: 20,
            contextWindow: 1_000_000,
          },
          'claude-haiku-5': {
            inputTokens: 50,
            outputTokens: 5,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            contextWindow: 200_000,
          },
        },
        total_cost_usd: 0.25,
      })
    }
    const result = await s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    expect(result).toEqual({
      stopReason: 'end_turn',
      tokens: { total: 1030, input: 3, output: 7, thought: null, cacheRead: 1000, cacheWrite: 20 },
      models: [
        {
          model: 'claude-opus-5',
          tokens: {
            total: 1030,
            input: 3,
            output: 7,
            thought: null,
            cacheRead: 1000,
            cacheWrite: 20,
          },
        },
        {
          model: 'claude-haiku-5',
          tokens: { total: 55, input: 50, output: 5, thought: null, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    })
    expect(target.entries()).toMatchObject([
      { kind: 'thought', id: 'm:msg_1', markdown: 'Plan' },
      { kind: 'agent', id: 'm:msg_1#agent', markdown: 'Hello', streaming: true },
    ])
    expect(target.thread.session.usage).toMatchObject({
      used: 1003,
      size: 1_000_000,
      cost: { amount: 0.25, currency: 'USD' },
    })
    expect(target.effects).toContainEqual({ kind: 'request', cache: { read: 1000, written: 0 } })
    expect(s.sdk.last.inputs[0]!.message.content).toEqual([{ type: 'text', text: 'Hi' }])
  })

  it('takes the latest request input from its response when its start counts none', async () => {
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        stream(query, {
          type: 'message_start',
          message: {
            id: 'msg_1',
            usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        }),
        assistant(query, 'msg_1', [{ type: 'text', text: 'a.txt' }], {
          message: {
            id: 'msg_1',
            model: 'claude-opus-5',
            content: [{ type: 'text', text: 'a.txt' }],
            usage: {
              input_tokens: 12,
              cache_read_input_tokens: 900,
              cache_creation_input_tokens: 40,
              output_tokens: 7,
            },
          },
        }),
        stream(query, { type: 'message_delta', usage: { output_tokens: 7 } }),
        stream(query, { type: 'message_stop' }),
      )
      query.finish()
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    expect(target.thread.session.lastRequest).toMatchObject({
      input: 12,
      cacheRead: 900,
      cacheWrite: 40,
      output: 7,
    })
  })

  describe("the latest request's input as its message_delta counts it", () => {
    const usageOf = (input: number, read: number, written: number, output: number) => ({
      input_tokens: input,
      cache_read_input_tokens: read,
      cache_creation_input_tokens: written,
      output_tokens: output,
    })
    /** One request that starts with `start` and ends with `delta`, and the turn's result. */
    const play = async (start: ApiUsage, delta: ApiUsage) => {
      s.sdk.script = (query) => {
        query.running()
        query.emit(
          stream(query, { type: 'message_start', message: { id: 'msg_1', usage: start } }),
          assistant(query, 'msg_1', [{ type: 'text', text: 'Hello' }], {
            message: {
              id: 'msg_1',
              model: 'claude-opus-5',
              content: [{ type: 'text', text: 'Hello' }],
              usage: start,
            },
          }),
          // A subagent's request is its own, not the main thread's.
          stream(
            query,
            { type: 'message_delta', usage: usageOf(1, 2, 3, 4) },
            { parent_tool_use_id: 'toolu_1' },
          ),
          stream(query, { type: 'message_delta', usage: delta }),
          stream(query, { type: 'message_stop' }),
        )
        query.finish({ usage: usageOf(12, 900, 40, 7) })
      }
      return await s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    }

    it.each([
      {
        name: 'the official API, which repeats the counts of the start',
        start: usageOf(12, 900, 40, 1),
        delta: usageOf(12, 900, 40, 7),
        expected: { input: 12, cacheRead: 900, cacheWrite: 40, output: 7 },
      },
      {
        name: 'the official API, when only the output is counted at the end',
        start: usageOf(12, 900, 40, 1),
        delta: { output_tokens: 7 },
        expected: { input: 12, cacheRead: 900, cacheWrite: 40, output: 7 },
      },
      {
        name: 'a compatible gateway, which starts with an estimate',
        start: usageOf(950, 0, 0, 0),
        delta: usageOf(12, 900, 40, 7),
        expected: { input: 12, cacheRead: 900, cacheWrite: 40, output: 7 },
      },
      {
        name: 'a gateway that sends some of the counts, zero among them',
        start: usageOf(950, 0, 40, 0),
        delta: {
          input_tokens: 0,
          cache_read_input_tokens: 900,
          cache_creation_input_tokens: null,
          output_tokens: 7,
        },
        expected: { input: 0, cacheRead: 900, cacheWrite: 40, output: 7 },
      },
    ])('follows $name', async ({ start, delta, expected }) => {
      await play(start, delta)
      expect(target.thread.session.lastRequest).toMatchObject(expected)
    })

    it('counts the request and its tokens once', async () => {
      const outcome = async (delta: ApiUsage) => {
        const effects = target.effects.length
        const result = await play(usageOf(950, 0, 0, 0), delta)
        const requests = target.effects.slice(effects).filter(({ kind }) => kind === 'request')
        const { used, tokens, cost } = target.thread.session.usage!
        return { result, requests, used, tokens, cost }
      }
      const without = await outcome({ output_tokens: 7 })
      const counted = await outcome(usageOf(12, 900, 40, 7))
      expect(counted).toEqual(without)
      expect(counted.requests).toHaveLength(1)
      expect(counted.result.tokens).toMatchObject({ input: 12, cacheRead: 900, cacheWrite: 40 })
    })
  })

  it('says what each main-thread request read from the prompt cache and wrote to it', async () => {
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        stream(query, {
          type: 'message_start',
          message: {
            id: 'msg_1',
            usage: {
              input_tokens: 2,
              cache_read_input_tokens: 41_321,
              cache_creation_input_tokens: 206_599,
            },
          },
        }),
        // A subagent's request renews no cache of the session's own thread.
        {
          ...stream(query, {
            type: 'message_start',
            message: {
              id: 'msg_2',
              usage: {
                input_tokens: 9,
                cache_read_input_tokens: 5,
                cache_creation_input_tokens: 7,
              },
            },
          }),
          parent_tool_use_id: 'toolu_1',
        } as SdkMessage,
        stream(query, { type: 'message_start', message: { id: 'msg_3' } }),
      )
      query.finish()
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    expect(target.effects.filter((effect) => effect.kind === 'request')).toEqual([
      { kind: 'request', cache: { read: 41_321, written: 206_599 } },
      { kind: 'request' },
    ])
  })

  it('ends a reply when its text block ends, while the turn goes on', async () => {
    s.sdk.script = (query) => query.running()
    const running = s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    await settle()
    const query = s.sdk.last
    const text = (value: string, index: number): SdkMessage =>
      stream(query, {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: value },
      })
    query.emit(
      stream(query, { type: 'message_start', message: { id: 'msg_1' } }),
      stream(query, {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
      text('Done.', 0),
      stream(query, { type: 'content_block_stop', index: 0 }),
    )
    await settle()
    expect(target.entries()).toMatchObject([
      { kind: 'agent', id: 'm:msg_1', markdown: 'Done.', streaming: false },
    ])
    // A later text block of the same message carries on the reply.
    query.emit(
      stream(query, {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'text', text: '' },
      }),
      text(' More.', 1),
    )
    await settle()
    expect(target.entries()).toMatchObject([
      { kind: 'agent', id: 'm:msg_1', markdown: 'Done. More.', streaming: true },
    ])
    query.finish()
    await running
  })

  it("times the main thread's requests from when they went out to their message_stop", async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      target.thread = applyPatches(target.thread, [
        { op: 'session.update', changes: { turnStartedAt: 9_000 } },
      ])
      s.sdk.script = (query) => query.running()
      const running = s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
      await settle()
      const query = s.sdk.last
      const at = async (time: number, ...messages: SdkMessage[]) => {
        vi.setSystemTime(time)
        query.emit(...messages)
        await settle()
      }
      const start = (id: string, output = 1, extra = {}): SdkMessage =>
        stream(
          query,
          { type: 'message_start', message: { id, usage: { output_tokens: output } } },
          extra,
        )
      const end = (tokens: number, extra = {}): SdkMessage[] => [
        stream(query, { type: 'message_delta', usage: { output_tokens: tokens } }, extra),
        stream(query, { type: 'message_stop' }, extra),
      ]
      const toolResult = {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }],
        },
        parent_tool_use_id: null,
        session_id: query.sessionId,
      } as SdkMessage
      const system = (fields: Record<string, unknown>) =>
        ({ type: 'system', session_id: query.sessionId, ...fields }) as SdkMessage

      await at(10_000, start('msg_1'))
      await at(
        11_000,
        stream(query, {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} },
        }),
      )
      await at(12_000, ...end(200))
      // From the turn's start to message_stop, the wait for its first token included.
      expect(target.thread.session.speed).toEqual({
        basis: 'overall',
        last: {
          tokens: 200,
          ms: 3_000,
          approx: false,
          firstTokenMs: 1_000,
          streamedTokens: 200,
        },
        recent: [{ rate: 66.7, approx: false, tokens: 200 }],
        turn: { since: 9_000, tokens: 200, ms: 3_000, requests: 1, approx: 0 },
        session: { tokens: 200, ms: 3_000, requests: 1, approx: 0 },
        firstToken: { ms: 1_000, requests: 1 },
      })
      // The latest request, from when it went out to its end.
      expect(target.thread.session.lastRequest).toEqual({
        id: expect.any(Number),
        at: 9_000,
        input: null,
        cacheRead: null,
        cacheWrite: null,
        output: 200,
        ms: 3_000,
      })

      await at(15_000, toolResult)
      // A subagent's request is its own, not the main thread's.
      const child = { parent_tool_use_id: 'toolu_9' }
      await at(15_100, start('msg_s', 1, child))
      await at(15_500, start('msg_2'))
      await at(16_100, ...end(500, child))
      await at(16_500, ...end(300))
      expect(target.thread.session.speed).toMatchObject({
        last: { tokens: 300, ms: 1_500, approx: false, firstTokenMs: 500 },
        recent: [
          { rate: 66.7, tokens: 200 },
          { rate: 200, tokens: 300 },
        ],
        turn: { tokens: 500, ms: 4_500, requests: 2 },
      })

      // Too few tokens say nothing about speed.
      await at(17_000, start('msg_3'))
      await at(18_000, ...end(40))
      expect(target.thread.session.speed?.session.requests).toBe(2)

      // Sent whole through a buffering proxy: still timed from the tool result, like the others.
      await at(20_000, toolResult)
      await at(24_000, start('msg_4', 600))
      await at(24_010, ...end(600))
      expect(target.thread.session.speed).toMatchObject({
        last: { tokens: 600, ms: 4_010, approx: false, firstTokenMs: 4_000 },
        turn: { tokens: 1_100, ms: 8_510, requests: 3, approx: 0 },
        // It streamed nothing, so it times no first token.
        firstToken: { ms: 1_500, requests: 2 },
      })

      // A process that just started, or a compaction that just ended, starts the next request.
      await at(30_000, toolResult)
      await at(36_000, system({ subtype: 'init' }))
      await at(37_000, start('msg_5'))
      await at(38_000, ...end(400))
      expect(target.thread.session.speed?.last).toEqual({
        tokens: 400,
        ms: 2_000,
        approx: false,
        firstTokenMs: 1_000,
        streamedTokens: 400,
      })
      await at(40_000, toolResult)
      await at(52_000, system({ subtype: 'compact_boundary' }))
      await at(53_000, start('msg_6'))
      await at(54_000, ...end(400))
      expect(target.thread.session.speed?.last).toMatchObject({ ms: 2_000, firstTokenMs: 1_000 })
      query.finish()
      await running
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads context summaries from the running query without sending another prompt', async () => {
    s.sdk.script = (query) => query.running()
    const running = s.connection.prompt(sessionId, [{ type: 'text', text: 'Keep working' }])
    await settle()
    const query = s.sdk.last
    const queries = s.sdk.queries.length
    for (const totalTokens of [20_000, 160_000]) {
      s.sdk.context = { ...s.sdk.context, totalTokens }
      const snapshot = await s.connection.readContext!(sessionId, '/repo', {})
      expect(snapshot).toMatchObject({ used: totalTokens, size: 200_000 })
    }
    expect(s.sdk.queries).toHaveLength(queries)
    expect(query.inputs).toHaveLength(1)
    expect(query.calls.filter((call) => call.method === 'getContextUsage')).toEqual([
      { method: 'getContextUsage', args: [{ detail: 'summary' }] },
      { method: 'getContextUsage', args: [{ detail: 'summary' }] },
    ])
    query.finish()
    await running
  })

  it('gives a [1m] model 1M when the gateway answers with a dotted version (#10501)', async () => {
    const custom = await setup()
    const sizeWith = async (selected: string, answered: string) => {
      custom.sdk.settings = {
        model: selected,
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: '100000',
        },
      }
      const localTarget = new Target()
      const { sessionId: localId } = await custom.connection.newSession('/repo', {})
      custom.connection.register(localId, localTarget)
      custom.sdk.script = (query) => {
        query.running()
        query.emit(
          assistant(query, 'msg_1', [{ type: 'text', text: 'Done' }], {
            message: {
              id: 'msg_1',
              model: answered,
              content: [{ type: 'text', text: 'Done' }],
              usage: { input_tokens: 90_000, output_tokens: 500 },
            },
          }),
        )
        query.finish({
          usage: { input_tokens: 90_000, output_tokens: 500 },
          modelUsage: {
            [answered]: {
              inputTokens: 90_000,
              outputTokens: 500,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              contextWindow: 100_000,
            },
          },
        })
      }
      await custom.connection.prompt(localId, [{ type: 'text', text: 'Hi' }])
      custom.sdk.context = {
        model: answered,
        totalTokens: 90_500,
        maxTokens: 100_000,
        categories: [{ name: 'Messages', tokens: 90_500 }],
      }
      const breakdown = await custom.connection.readContext!(localId, '/repo', {})
      return [localTarget.thread.session.usage?.size, breakdown?.size]
    }
    expect(await sizeWith('copilot/claude-opus-5-5[1m]', 'copilot/claude-opus-5.5')).toEqual([
      1_000_000, 1_000_000,
    ])
    expect(await sizeWith('copilot/claude-haiku-5-5', 'copilot/claude-haiku-5.5')).toEqual([
      100_000, 100_000,
    ])
  })

  it('separates CLAUDE_CODE_MAX_CONTEXT_TOKENS from autoCompactWindow across stream, result, and readContext (#7257)', async () => {
    const custom = await setup()
    custom.sdk.settings = {
      autoCompactWindow: 272_000,
      model: 'group/ds-auto[1m]',
      modelSettings: {
        'group/ds-auto': { autoCompactWindow: 160_000 },
        'group/ds-open': { autoCompactWindow: 'auto' },
      },
      env: {
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
      },
    }
    const localTarget = new Target()
    const { sessionId: localId } = await custom.connection.newSession('/repo')
    custom.connection.register(localId, localTarget)

    custom.sdk.script = (query) => {
      query.running()
      query.emit(
        stream(query, {
          type: 'message_start',
          message: {
            id: 'msg_1',
            model: 'group/ds-auto[1m]',
            usage: { input_tokens: 1_000, cache_read_input_tokens: 24_000 },
          },
        }),
        assistant(query, 'msg_1', [{ type: 'text', text: 'Done' }], {
          message: {
            id: 'msg_1',
            model: 'group/ds-auto[1m]',
            content: [{ type: 'text', text: 'Done' }],
            usage: { input_tokens: 1_000, output_tokens: 500, cache_read_input_tokens: 24_000 },
          },
        }),
      )
      query.finish({
        usage: { input_tokens: 1_000, output_tokens: 500, cache_read_input_tokens: 24_000 },
        modelUsage: {
          'group/ds-auto[1m]': {
            inputTokens: 1_000,
            outputTokens: 500,
            cacheReadInputTokens: 24_000,
            cacheCreationInputTokens: 0,
            // Claude Code clamps modelUsage.contextWindow to autoCompactWindow (160k).
            contextWindow: 160_000,
          },
        },
        total_cost_usd: 0.02,
      })
    }

    await custom.connection.prompt(localId, [{ type: 'text', text: 'Hi' }])
    expect(localTarget.thread.session.usage).toMatchObject({
      used: 25_500,
      size: 1_000_000,
      autoCompactWindow: 160_000,
    })

    // readContext also separates 1M model max from the 160k autoCompactWindow even when Claude
    // Code reports maxTokens: 160_000 without rawMaxTokens.
    custom.sdk.context = {
      model: 'group/ds-auto[1m]',
      totalTokens: 25_500,
      maxTokens: 160_000,
      categories: [
        { name: 'Messages', tokens: 25_500 },
        { name: 'Free space', tokens: 134_500 },
      ],
    }
    const breakdown = await custom.connection.readContext!(localId, '/repo', {})
    expect(breakdown).toMatchObject({
      used: 25_500,
      size: 1_000_000,
      autoCompactWindow: 160_000,
    })
    expect(breakdown!.categories.find((c) => c.name === 'Free space')?.tokens).toBe(
      160_000 - 25_500,
    )

    // Switching to a model with `autoCompactWindow: "auto"` clears the threshold while keeping 1M max.
    custom.sdk.script = (query) => {
      query.running()
      query.emit(
        assistant(query, 'msg_2', [{ type: 'text', text: 'Switched' }], {
          message: {
            id: 'msg_2',
            model: 'group/ds-open[1m]',
            content: [{ type: 'text', text: 'Switched' }],
            usage: { input_tokens: 2_000, output_tokens: 100, cache_read_input_tokens: 25_000 },
          },
        }),
      )
      query.finish({
        modelUsage: {
          'group/ds-open[1m]': {
            inputTokens: 2_000,
            outputTokens: 100,
            cacheReadInputTokens: 25_000,
            cacheCreationInputTokens: 0,
            contextWindow: 1_048_576,
          },
        },
      })
    }
    await custom.connection.prompt(localId, [{ type: 'text', text: 'Next' }])
    expect(localTarget.thread.session.usage?.size).toBe(1_000_000)
    expect(localTarget.thread.session.usage?.autoCompactWindow).toBeUndefined()
    expect(localTarget.thread.session.usage).not.toHaveProperty('autoCompactWindow')
  })

  it('retains rawMaxTokens model window when Claude Code clamps modelUsage.contextWindow to autoCompactWindow', async () => {
    const custom = await setup()
    custom.sdk.settings = { autoCompactWindow: 500_000 }
    const localTarget = new Target()
    const { sessionId: localId } = await custom.connection.newSession('/repo')
    custom.connection.register(localId, localTarget)

    custom.sdk.context = {
      model: 'claude-opus-5',
      totalTokens: 12_000,
      maxTokens: 500_000,
      rawMaxTokens: 1_000_000,
      categories: [
        { name: 'Messages', tokens: 12_000 },
        { name: 'Free space', tokens: 988_000 },
      ],
    }
    const snapshot = await custom.connection.readContext!(localId, '/repo', {})
    expect(snapshot).toMatchObject({ size: 1_000_000, autoCompactWindow: 500_000 })

    custom.sdk.script = (query) => {
      query.running()
      query.emit(
        assistant(query, 'msg_1', [{ type: 'text', text: 'Ok' }], {
          message: {
            id: 'msg_1',
            model: 'claude-opus-5',
            content: [{ type: 'text', text: 'Ok' }],
            usage: { input_tokens: 1_000, output_tokens: 20, cache_read_input_tokens: 11_000 },
          },
        }),
      )
      query.finish({
        modelUsage: {
          'claude-opus-5': {
            inputTokens: 1_000,
            outputTokens: 20,
            cacheReadInputTokens: 11_000,
            cacheCreationInputTokens: 0,
            contextWindow: 500_000,
          },
        },
      })
    }
    await custom.connection.prompt(localId, [{ type: 'text', text: 'Go' }])
    expect(localTarget.thread.session.usage).toMatchObject({
      used: 12_020,
      size: 1_000_000,
      autoCompactWindow: 500_000,
    })
  })

  it('keeps the model window when getContextUsage clamps rawMaxTokens to autoCompactWindow (#8841)', async () => {
    const custom = await setup()
    custom.sdk.settings = { autoCompactWindow: 400_000 }
    const localTarget = new Target()
    const { sessionId: localId } = await custom.connection.newSession('/repo')
    custom.connection.register(localId, localTarget)
    custom.sdk.context = {
      model: 'claude-opus-5-6',
      totalTokens: 12_000,
      maxTokens: 400_000,
      rawMaxTokens: 400_000,
      categories: [
        { name: 'Messages', tokens: 12_000 },
        { name: 'Free space', tokens: 388_000 },
      ],
    }
    custom.sdk.script = (query) => {
      query.running()
      query.emit(
        assistant(query, 'msg_1', [{ type: 'text', text: 'Ok' }], {
          message: {
            id: 'msg_1',
            model: 'claude-opus-5-6',
            content: [{ type: 'text', text: 'Ok' }],
            usage: { input_tokens: 1_000, output_tokens: 20, cache_read_input_tokens: 11_000 },
          },
        }),
      )
      query.finish({
        modelUsage: {
          'claude-opus-5-6': {
            inputTokens: 1_000,
            outputTokens: 20,
            cacheReadInputTokens: 11_000,
            cacheCreationInputTokens: 0,
            contextWindow: 1_000_000,
          },
        },
      })
    }
    const window = { size: 1_000_000, autoCompactWindow: 400_000 }
    for (const text of ['one', 'two']) {
      await custom.connection.prompt(localId, [{ type: 'text', text }])
      expect(localTarget.thread.session.usage).toMatchObject(window)
      expect(await custom.connection.readContext!(localId, '/repo', {})).toMatchObject(window)
    }
    // A session no query runs for is read through a temporary one, which has no result of its own.
    expect(await custom.connection.readContext!('closed', '/repo', {})).toMatchObject(window)
  })

  it('keeps cached model windows unclamped and apart per provider (#9115)', async () => {
    const s = await setup()
    s.sdk.settings = { autoCompactWindow: 400_000 }
    s.sdk.context = {
      model: 'claude-opus-5-6',
      totalTokens: 12_000,
      maxTokens: 400_000,
      rawMaxTokens: 400_000,
      categories: [{ name: 'Messages', tokens: 12_000 }],
    }
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, new Target())
    for (const contextWindow of [1_000_000, 400_000]) {
      s.sdk.script = (query) => {
        query.running()
        query.finish({ modelUsage: { 'claude-opus-5-6': { contextWindow } } as never })
      }
      await s.connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    }
    expect(await s.connection.readContext!('closed', '/repo', {})).toMatchObject({
      size: 1_000_000,
      autoCompactWindow: 400_000,
    })
    const provider = (token: string) => {
      const env = {
        ANTHROPIC_BASE_URL: 'https://gateway.example',
        ANTHROPIC_AUTH_TOKEN: token,
        ANTHROPIC_MODEL: 'claude-opus-5-6',
      }
      return { providerLaunch: { env, claudeFlagEnv: env } }
    }
    const elsewhere = await s.connection.readContext!('closed', '/repo', provider('one'))
    expect(elsewhere?.size).toBe(400_000)

    s.sdk.script = (query) => {
      query.running()
      query.finish({
        modelUsage: { 'claude-opus-5-6': { contextWindow: 800_000 } } as never,
      })
    }
    const own = await s.connection.newSession('/repo', provider('one'))
    s.connection.register(own.sessionId, new Target())
    await s.connection.prompt(own.sessionId, [{ type: 'text', text: 'go' }])
    const sizes = await Promise.all(
      [provider('one'), provider('two'), {}].map(
        async (options) => (await s.connection.readContext!('closed', '/repo', options))?.size,
      ),
    )
    expect(sizes).toEqual([800_000, 400_000, 1_000_000])
  })

  it('keeps the context it knows when a provider counts no tokens', async () => {
    const turn =
      (counts: boolean) =>
      (query: FakeQuery): void => {
        const tokens = counts ? 1000 : 0
        query.running()
        query.emit(
          stream(query, {
            type: 'message_start',
            message: {
              id: 'msg_1',
              usage: { input_tokens: counts ? 3 : 0, cache_read_input_tokens: tokens },
            },
          }),
          assistant(query, 'msg_1', [{ type: 'text', text: 'ok' }], {
            message: {
              id: 'msg_1',
              model: 'claude-opus-5',
              content: [{ type: 'text', text: 'ok' }],
              usage: {
                input_tokens: counts ? 3 : 0,
                output_tokens: counts ? 7 : 0,
                cache_read_input_tokens: tokens,
              },
            },
          }),
        )
        query.finish({
          usage: { input_tokens: counts ? 3 : 0, output_tokens: counts ? 7 : 0 },
          modelUsage: {
            'claude-opus-5': {
              inputTokens: counts ? 3 : 0,
              outputTokens: counts ? 7 : 0,
              cacheReadInputTokens: tokens,
              cacheCreationInputTokens: 0,
              contextWindow: 500_000,
            },
          },
        })
      }
    s.sdk.script = turn(true)
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'one' }])
    expect(target.thread.session.usage).toMatchObject({ used: 1010, size: 500_000 })
    s.sdk.script = turn(false)
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'two' }])
    expect(target.thread.session.usage).toMatchObject({ used: 1010, size: 500_000 })
  })

  it('preserves pending post-compaction usage across result and zero-count messages', async () => {
    const s = await setup()
    const target = new Target()
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, target)
    target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            usage: { used: 0, size: 200_000, cost: null, tokens: null, pending: true },
            lastRequest: null,
          },
        },
      ],
      effects: [],
    })

    // A result closing a compaction turn carries cost/window, never turning pending into 0%.
    s.sdk.script = (query) => {
      query.running()
      query.finish({ total_cost_usd: 0.05 })
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: '/compact' }])
    expect(target.thread.session.usage).toMatchObject({
      used: 0,
      size: 200_000,
      cost: { amount: 0.05, currency: 'USD' },
      pending: true,
    })

    // Zero-token streaming/assistant updates keep pending until real token counts arrive.
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        stream(query, {
          type: 'message_start',
          message: {
            id: 'msg_zero',
            usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        }),
        assistant(query, 'msg_zero', [{ type: 'text', text: 'ok' }], {
          message: {
            id: 'msg_zero',
            model: 'claude-opus-5',
            content: [{ type: 'text', text: 'ok' }],
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        }),
      )
      query.finish({ total_cost_usd: 0.05 })
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'zero' }])
    expect(target.thread.session.usage).toMatchObject({ used: 0, size: 200_000, pending: true })
    expect(target.thread.session.lastRequest).toBeNull()

    // A real subsequent request clears pending with non-zero usage.
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        assistant(query, 'msg_real', [{ type: 'text', text: 'done' }], {
          message: {
            id: 'msg_real',
            model: 'claude-opus-5',
            content: [{ type: 'text', text: 'done' }],
            usage: { input_tokens: 500, output_tokens: 20, cache_read_input_tokens: 1_000 },
          },
        }),
      )
      query.finish({ total_cost_usd: 0.06 })
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'real' }])
    expect(target.thread.session.usage?.used).toBe(1520)
    expect(target.thread.session.usage?.pending).toBeUndefined()
  })

  it('clears an earlier SDK total when a non-Claude model contributes (#13097)', async () => {
    const usage = {
      inputTokens: 100,
      outputTokens: 10,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      contextWindow: 200_000,
    }
    const claude = { 'anthropic/Claude-Sonnet-4-6[1m]': usage }
    s.sdk.script = (query) => {
      query.running()
      query.finish({ modelUsage: claude, total_cost_usd: 0.05 })
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'one' }])
    expect(target.thread.session.usage?.cost?.amount).toBe(0.05)
    s.sdk.script = (query) => {
      query.running()
      query.finish({
        modelUsage: { ...claude, 'deepseek-v4.1-flash': usage },
        total_cost_usd: 8,
      })
    }
    const result = await s.connection.prompt(sessionId, [{ type: 'text', text: 'two' }])
    expect(result.models).toMatchObject([{ model: 'deepseek-v4.1-flash', tokens: { total: 110 } }])
    expect(target.thread.session.usage?.cost).toBeNull()
    await s.connection.resumeSession(sessionId, '/repo', { stepAllowedPaths: ['docs/'] })
    s.sdk.script = (query) => {
      query.running()
      query.finish({ total_cost_usd: 8, modelUsage: {} })
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: '/compact' }])
    expect(target.thread.session.usage?.cost).toBeNull()
  })

  it.each([
    ['https://relay.example.com', null],
    ['   ', { amount: 0.05, currency: 'USD' }],
    ['https://api.anthropic.com', { amount: 0.05, currency: 'USD' }],
  ] as const)('checks the Claude cost for endpoint %s (#13097)', async (url, cost) => {
    const env = { ANTHROPIC_BASE_URL: url }
    const opened = await s.connection.newSession('/repo', {
      providerLaunch: { env, claudeFlagEnv: env },
    })
    const other = new Target()
    s.connection.register(opened.sessionId, other)
    s.sdk.script = (query) => {
      query.running()
      query.finish({ total_cost_usd: 0.05, modelUsage: {} })
    }
    await s.connection.prompt(opened.sessionId, [{ type: 'text', text: '/compact' }])
    expect(other.thread.session.usage?.cost).toEqual(cost)
  })

  it('keeps ignoring a gateway total after reopening on the official endpoint (#13097)', async () => {
    const env = { ANTHROPIC_BASE_URL: 'https://gateway.example' }
    const { sessionId: id } = await s.connection.newSession('/repo', {
      providerLaunch: { env, claudeFlagEnv: env },
    })
    const other = new Target()
    s.connection.register(id, other)
    s.sdk.script = (query) => {
      query.running()
      query.finish({ modelUsage: {}, total_cost_usd: 8 })
    }
    await s.connection.prompt(id, [{ type: 'text', text: 'start' }])
    expect(other.thread.session.usage?.cost).toBeNull()
    const previous = s.sdk.last
    await s.connection.resumeSession(id, '/repo', { stepAllowedPaths: ['docs/'] })
    expect(s.sdk.last).not.toBe(previous)
    await s.connection.prompt(id, [{ type: 'text', text: '/compact' }])
    expect(other.thread.session.usage?.cost).toBeNull()
  })

  it('checks inherited model totals before an immediate /compact on resume (#13097)', async () => {
    const config = await mkdtemp(path.join(os.tmpdir(), 'kettu-resume-cost-'))
    try {
      const id = '11111111-2222-4333-8444-555555555555'
      const folder = path.join(config, 'projects', '-repo')
      await mkdir(folder, { recursive: true })
      const modelUsage = { 'deepseek-v4.1-flash': { inputTokens: 100, outputTokens: 10 } }
      const line = JSON.stringify({ type: 'cost-state', sessionId: id, modelUsage })
      await writeFile(path.join(folder, `${id}.jsonl`), line + '\n')
      const t = await setup({ CLAUDE_CONFIG_DIR: config })
      const resumed = new Target()
      await t.connection.resumeSession(id, '/repo')
      t.connection.register(id, resumed)
      t.sdk.script = (query) => {
        query.running()
        query.finish({ modelUsage: {}, total_cost_usd: 8 })
      }
      await t.connection.prompt(id, [{ type: 'text', text: '/compact' }])
      expect(resumed.thread.session.usage?.cost).toBeNull()
    } finally {
      await rm(config, { recursive: true, force: true })
    }
  })

  it('does not treat a blank base URL as a gateway (#13097)', () => {
    expect(ignoreSdkCostOnOpen('  ')).toBe(false)
    expect(ignoreSdkCostOnOpen('  ', true)).toBe(true)
  })

  it('ignores whitespace and padded synthetic model ids (#13097)', () => {
    expect(isNonClaudeModel('   ')).toBe(false)
    expect(isNonClaudeModel(' <synthetic> ')).toBe(false)
    expect(isNonClaudeModel(' glm-5 ')).toBe(true)
  })

  it.each([false, true])(
    'remembers a non-Claude reply omitted from the final breakdown (subagent: %s) (#13097)',
    async (child) => {
      s.sdk.script = (query) => {
        query.running()
        for (const model of ['glm-5', 'claude-sonnet-4-6']) {
          const content = [{ type: 'text', text: 'ok' }]
          query.emit(
            assistant(query, model, content, {
              ...(child && model === 'glm-5'
                ? { parent_tool_use_id: 'toolu_a', agent_id: 'task-1' }
                : {}),
              message: { id: model, model, content },
            }),
          )
        }
        query.finish({
          modelUsage: {
            'claude-sonnet-4-6': {
              inputTokens: 10,
              outputTokens: 2,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
            },
          },
          total_cost_usd: 8,
        })
      }
      await s.connection.prompt(sessionId, [{ type: 'text', text: 'start' }])
      expect(target.thread.session.usage?.cost).toBeNull()
    },
  )

  it('keeps official cost when the SDK also counts a synthetic model (#13097)', async () => {
    const usage = {
      inputTokens: 10,
      outputTokens: 1,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    }
    s.sdk.script = (query) => {
      query.running()
      query.finish({
        modelUsage: { 'claude-sonnet-4-6': usage, '<synthetic>': usage },
        total_cost_usd: 0.25,
      })
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'start' }])
    expect(target.thread.session.usage?.cost).toEqual({ amount: 0.25, currency: 'USD' })
  })

  it.each([false, true])(
    'checks the observed model even with a Claude breakdown (%s) (#13097)',
    async (withClaude) => {
      s.sdk.script = (query) => {
        query.running()
        const content = [{ type: 'text', text: 'ok' }]
        query.emit(
          assistant(query, 'm', content, { message: { id: 'm', model: 'glm-5', content } }),
        )
        const usage = {
          inputTokens: 10,
          outputTokens: 1,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        }
        query.finish({
          modelUsage: withClaude ? { 'claude-sonnet-4-6': usage } : {},
          total_cost_usd: 8,
        })
      }
      await s.connection.prompt(sessionId, [{ type: 'text', text: 'start' }])
      expect(target.thread.session.usage?.cost).toBeNull()
    },
  )

  it('retains native Bedrock Claude cost when a later total is missing (#13097)', async () => {
    const t = await setup({ CLAUDE_CODE_USE_BEDROCK: '1' })
    const { sessionId: id } = await t.connection.newSession('/repo')
    const other = new Target()
    t.connection.register(id, other)
    const model =
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-6-v1:0'
    const usage = {
      inputTokens: 100,
      outputTokens: 10,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    }
    for (const total of [0.25, undefined, null]) {
      t.sdk.script = (query) => {
        query.running()
        query.finish({
          modelUsage: { [model]: usage },
          total_cost_usd: total as number | undefined,
        })
      }
      await t.connection.prompt(id, [{ type: 'text', text: 'go' }])
      expect(other.thread.session.usage?.cost).toEqual({ amount: 0.25, currency: 'USD' })
    }
  })

  it("counts each turn's own spend from the running totals", async () => {
    let turn = 0
    s.sdk.script = (query) => {
      turn++
      query.running()
      query.emit(assistant(query, `msg_${turn}`, [{ type: 'text', text: 'ok' }]))
      query.finish({
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: {
          'claude-opus-5': {
            inputTokens: turn * 10,
            outputTokens: turn,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        },
      })
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'one' }])
    const second = await s.connection.prompt(sessionId, [{ type: 'text', text: 'two' }])
    expect(second.models).toEqual([
      {
        model: 'claude-opus-5',
        tokens: { total: 11, input: 10, output: 1, thought: null, cacheRead: 0, cacheWrite: 0 },
      },
    ])
  })

  it('names the Claude Code version a session opens and resumes on, when it says', async () => {
    s.sdk.init = { ...s.sdk.init, claude_code_version: '2.1.325' }
    expect((await s.connection.newSession('/repo')).harnessVersion).toBe('2.1.325')
    expect((await s.connection.resumeSession('old-session', '/repo')).harnessVersion).toBe(
      '2.1.325',
    )
    s.sdk.init = { ...s.sdk.init, claude_code_version: undefined }
    expect((await s.connection.resumeSession('older-session', '/repo')).harnessVersion).toBe(
      undefined,
    )
  })

  it("takes the first result after a resume as the history's totals", async () => {
    const resumed = new Target()
    await s.connection.resumeSession('old-session', '/repo')
    s.connection.register('old-session', resumed)
    s.sdk.script = (query) => {
      query.running()
      query.emit(assistant(query, 'msg_9', [{ type: 'text', text: 'ok' }]))
      query.finish({
        usage: { input_tokens: 4, output_tokens: 2 },
        modelUsage: {
          'claude-opus-5': {
            inputTokens: 9000,
            outputTokens: 900,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        },
      })
    }
    const result = await s.connection.prompt('old-session', [{ type: 'text', text: 'again' }])
    expect(result.models).toEqual([
      {
        model: 'claude-opus-5',
        tokens: { total: 6, input: 4, output: 2, thought: null, cacheRead: 0, cacheWrite: 0 },
      },
    ])
  })

  it("counts the first turn after a resume in full when its log has the history's totals", async () => {
    const config = await mkdtemp(path.join(os.tmpdir(), 'kettu-resume-'))
    const usage = (input: number, output: number) => ({
      inputTokens: input,
      outputTokens: output,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    })
    const old = '11111111-2222-4333-8444-555555555555'
    const folder = path.join(config, 'projects', '-repo')
    await mkdir(folder, { recursive: true })
    const line = (id: string, input: number) =>
      JSON.stringify({
        type: 'cost-state',
        sessionId: id,
        modelUsage: { 'claude-opus-5': usage(input, 900) },
      })
    await writeFile(
      path.join(folder, `${old}.jsonl`),
      [line(old, 100), line(old, 9000), line('another-session', 1), ''].join('\n'),
    )
    const t = await setup({ CLAUDE_CONFIG_DIR: config })
    try {
      await t.connection.resumeSession(old, '/repo')
      t.connection.register(old, new Target())
      t.sdk.script = (query) => {
        query.running()
        query.emit(assistant(query, 'msg_9', [{ type: 'text', text: 'ok' }]))
        query.finish({
          usage: { input_tokens: 4, output_tokens: 2 },
          // A permission check used 50 more beside the reply.
          modelUsage: { 'claude-opus-5': usage(9054, 903) as never },
        })
      }
      await vi.waitFor(async () => {
        const session = (
          t.connection as unknown as { sessions: Map<string, { inherited: unknown }> }
        ).sessions.get(old)
        expect(session?.inherited).not.toBeNull()
      })
      const result = await t.connection.prompt(old, [{ type: 'text', text: 'again' }])
      expect(result.models).toEqual([
        {
          model: 'claude-opus-5',
          tokens: { total: 57, input: 54, output: 3, thought: null, cacheRead: 0, cacheWrite: 0 },
        },
      ])
    } finally {
      await rm(config, { recursive: true, force: true })
    }
  })

  it('shows a tool call with its input, then its result', async () => {
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        stream(query, { type: 'message_start', message: { id: 'msg_1' } }),
        stream(query, {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} },
        }),
        assistant(query, 'msg_1', [
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'Bash',
            input: { command: 'ls', description: 'List files' },
          },
        ]),
        {
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.ts\nb.ts' }],
          },
          parent_tool_use_id: null,
          tool_use_result: { stdout: 'a.ts\nb.ts', stderr: '', interrupted: false },
          session_id: query.sessionId,
        } as SdkMessage,
      )
      query.finish()
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'ls' }])
    expect(target.entry('t:toolu_1')).toMatchObject({
      kind: 'tool',
      title: 'ls',
      toolKind: 'execute',
      status: 'completed',
      rawInput: 'ls',
      description: 'List files',
      content: [{ type: 'markdown', markdown: '```console\na.ts\nb.ts\n```' }],
    })
    expect(target.effects.filter((effect) => effect.kind === 'tool')).toMatchObject([
      { phase: 'started', toolCallId: 'toolu_1' },
      { phase: 'ended', toolCallId: 'toolu_1', output: '```console\na.ts\nb.ts\n```' },
    ])
  })

  it("keeps what a workflow tool returned for its card, without a report's facts", async () => {
    const result = {
      accepted: true,
      checks: [{ check: 'outcome', ok: true, detail: null }],
      next: { kind: 'pick', steps: ['build'] },
      facts: { agents: [] },
    }
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        assistant(query, 'msg_1', [
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'mcp__kettu__report_step',
            input: { outcome: 'Done' },
          },
          { type: 'tool_use', id: 'toolu_2', name: 'mcp__other__report_step', input: {} },
        ]),
        {
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Accepted.' }],
          },
          parent_tool_use_id: null,
          tool_use_result: JSON.stringify(result),
          session_id: query.sessionId,
        } as SdkMessage,
        {
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'Other.' }],
          },
          parent_tool_use_id: null,
          tool_use_result: JSON.stringify(result),
          session_id: query.sessionId,
        } as SdkMessage,
      )
      query.finish()
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'report' }])
    expect(target.entry('t:toolu_1')).toMatchObject({
      status: 'completed',
      structured: {
        accepted: true,
        checks: [{ check: 'outcome', ok: true, detail: null }],
        next: { kind: 'pick', steps: ['build'] },
      },
    })
    expect(target.entry('t:toolu_1')).not.toHaveProperty('structured.facts')
    expect(target.entry('t:toolu_2')).not.toHaveProperty('structured')
  })

  it("labels the tool calls Claude Code's summary names, and skips one it names wrongly", async () => {
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        assistant(query, 'msg_1', [
          { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
          { type: 'tool_use', id: 'toolu_2', name: 'Read', input: { file_path: '/repo/a.ts' } },
        ]),
        {
          type: 'tool_use_summary',
          summary: 'Listed the files',
          preceding_tool_use_ids: ['toolu_1', 'toolu_2', 'toolu_missing'],
          session_id: query.sessionId,
        } as SdkMessage,
      )
      query.finish()
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'ls' }])
    expect(target.entry('t:toolu_1')).toMatchObject({ kind: 'tool', label: 'Listed the files' })
    expect(target.entry('t:toolu_2')).toMatchObject({ kind: 'tool', label: 'Listed the files' })
    expect(target.entry('t:toolu_missing')).toBeUndefined()
  })

  it('shows TodoWrite as the plan', async () => {
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        assistant(query, 'msg_1', [
          {
            type: 'tool_use',
            id: 'toolu_2',
            name: 'TodoWrite',
            input: {
              todos: [
                { content: 'Read', status: 'completed' },
                { content: 'Fix', status: 'in_progress' },
              ],
            },
          },
        ]),
      )
      query.finish()
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    expect(target.entries()).toMatchObject([
      {
        kind: 'plan',
        items: [
          { content: 'Read', status: 'completed', priority: 'medium' },
          { content: 'Fix', status: 'in_progress', priority: 'medium' },
        ],
      },
    ])
  })

  it('shows no row for the call of the plan tool', async () => {
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        assistant(query, 'msg_1', [
          {
            type: 'tool_use',
            id: 'toolu_3',
            name: 'mcp__kettu__set_plan',
            input: { steps: [{ content: 'Read', status: 'pending' }] },
          },
        ]),
      )
      query.emit({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_3', content: 'Plan saved.' }],
        },
        parent_tool_use_id: null,
        session_id: query.sessionId,
      } as SdkMessage)
      query.finish()
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    expect(target.entries()).toEqual([])
  })

  it('shows no row for the plan Claude Code writes in Plan mode into its own folder', async () => {
    planning(target)
    const plan = '/home/ada/.claude/plans/plan-how-to-add-lazy-hummingbird.md'
    const write = (id: string, file: string) => ({
      type: 'tool_use',
      id,
      name: 'Write',
      input: { file_path: file, content: '# Plan' },
    })
    const edit = (id: string, file: string) => ({
      type: 'tool_use',
      id,
      name: 'Edit',
      input: { file_path: file, old_string: '# Plan', new_string: '# Plan\n\nKeep it short.' },
    })
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        stream(query, { type: 'message_start', message: { id: 'msg_1' } }),
        stream(query, {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'toolu_w', name: 'Write', input: {} },
        }),
        assistant(query, 'msg_1', [write('toolu_w', plan)]),
        toolResult(query, 'toolu_w', 'File created.'),
        stream(query, { type: 'message_start', message: { id: 'msg_2' } }),
        stream(query, {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'toolu_e', name: 'Edit', input: {} },
        }),
        assistant(query, 'msg_2', [edit('toolu_e', plan)]),
        toolResult(query, 'toolu_e', 'File updated.'),
        // A file of the project is no plan, though Plan mode keeps Claude Code from writing it.
        assistant(query, 'msg_3', [write('toolu_x', '/repo/README.md')]),
        toolResult(query, 'toolu_x', 'File created.'),
      )
      query.finish()
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    expect(target.entries().map((entry) => entry.id)).toEqual(['t:toolu_x'])
  })

  it("finds the plans in the agent's own configuration folder", async () => {
    s = await setup({ CLAUDE_CONFIG_DIR: '/home/ada/.kettu/agents/claude-code~work' })
    target = new Target()
    sessionId = (await s.connection.newSession('/repo')).sessionId
    s.connection.register(sessionId, target)
    planning(target)
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        assistant(query, 'msg_1', [
          {
            type: 'tool_use',
            id: 'toolu_w',
            name: 'Write',
            input: {
              file_path: '/home/ada/.kettu/agents/claude-code~work/plans/a.md',
              content: '# Plan',
            },
          },
          {
            type: 'tool_use',
            id: 'toolu_x',
            name: 'Write',
            input: { file_path: '/home/ada/.claude/plans/b.md', content: '# Plan' },
          },
        ]),
        toolResult(query, 'toolu_w', 'File created.'),
        toolResult(query, 'toolu_x', 'File created.'),
      )
      query.finish()
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    expect(target.entries().map((entry) => entry.id)).toEqual(['t:toolu_x'])
  })

  it('shows no row for a memory write, unless it failed and so wrote nothing', async () => {
    const result = (id: string, content: string, failed: boolean) =>
      ({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: id, content, is_error: failed }],
        },
        parent_tool_use_id: null,
        session_id: sessionId,
      }) as SdkMessage
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        assistant(query, 'msg_1', [
          { type: 'tool_use', id: 'toolu_4', name: 'mcp__kettu__remember', input: { title: 'a' } },
          { type: 'tool_use', id: 'toolu_5', name: 'mcp__kettu__remember', input: { title: 'b' } },
        ]),
      )
      query.emit(result('toolu_4', 'Saved to project memory as a.', false))
      query.emit(result('toolu_5', 'This looks like a secret.', true))
      query.finish()
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    expect(target.entries()).toMatchObject([{ kind: 'tool', id: 't:toolu_5', status: 'failed' }])
  })

  it('fails a turn that needs a sign-in, and reads the sign-in again before the next one', async () => {
    s.sdk.script = (query) => {
      query.running()
      query.emit({
        type: 'assistant',
        message: {
          id: 'msg_x',
          model: '<synthetic>',
          content: [{ type: 'text', text: 'Not logged in · Please run /login' }],
        },
        parent_tool_use_id: null,
        error: 'authentication_failed',
        uuid: 'u-x',
        session_id: query.sessionId,
      } as SdkMessage)
      query.finish({
        subtype: 'success',
        is_error: true,
        result: 'Not logged in · Please run /login',
      })
    }
    const failed = s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    await expect(failed).rejects.toMatchObject({
      kind: 'auth_required',
      message: 'Not logged in · Please run /login',
    })
    expect(target.entries()).toEqual([])
    s.sdk.script = new FakeClaudeSdk().script
    const before = s.sdk.queries.length
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    expect(s.sdk.queries.length).toBe(before + 1)
    expect(s.sdk.last.options.resume).toBe(sessionId)
  })

  it('shows the output of a command Claude Code runs itself as its reply', async () => {
    s.sdk.script = (query) => {
      query.running()
      query.emit({
        type: 'assistant',
        message: {
          id: 'bca4585f',
          model: '<synthetic>',
          content: [{ type: 'text', text: 'No MCP servers are configured.' }],
        },
        parent_tool_use_id: null,
        uuid: 'u-mcp',
        session_id: query.sessionId,
      } as SdkMessage)
      query.finish({ result: 'No MCP servers are configured.' })
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: '/mcp' }]),
    ).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(target.entries()).toMatchObject([
      { kind: 'agent', id: 'm:bca4585f', markdown: 'No MCP servers are configured.' },
    ])
  })

  it('passes an error result on as the turn failing', async () => {
    s.sdk.script = (query) => {
      query.running()
      query.finish({ subtype: 'success', is_error: true, result: 'Credit balance is too low' })
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }]),
    ).rejects.toMatchObject({
      kind: 'agent_error',
      message: 'Credit balance is too low',
    })
  })

  it('steers a running turn, and leaves a message with no turn to Kettu', async () => {
    expect(await s.connection.steer(sessionId, [{ type: 'text', text: 'also' }])).toBe(
      'promptRequired',
    )
    let query!: FakeQuery
    s.sdk.script = (q) => {
      query = q
      if (q.inputs.length === 1) q.running()
    }
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'start' }])
    await settle()
    expect(await s.connection.steer(sessionId, [{ type: 'text', text: 'also' }])).toBe('injected')
    await settle()
    expect(query.inputs[1]).toMatchObject({
      priority: 'now',
      message: { content: [{ type: 'text', text: 'also' }] },
    })
    // The steering stops the part that ran, whose result says so; the turn runs on after it.
    query.emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: null,
      terminal_reason: 'aborted_streaming',
      total_cost_usd: 0,
      usage: {},
      modelUsage: {},
      session_id: query.sessionId,
    } as SdkMessage)
    query.finish()
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('leaves a message that may stop nothing to the next step, and tells what became of it', async () => {
    let query!: FakeQuery
    const withdrawn: string[] = []
    s.sdk.script = (q) => {
      query = q
      if (q.inputs.length > 1) return
      q.running()
      Object.assign(q, {
        cancelAsyncMessage: async (uuid: string) => withdrawn.push(uuid) > 0,
      })
    }
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'start' }])
    await settle()
    const read: Promise<boolean>[] = []
    const steer = (text: string) =>
      s.connection.steer(sessionId, [{ type: 'text', text }], {
        betweenSteps: true,
        read: (told) => void read.push(told),
      })
    expect(await steer('first')).toBe('injected')
    expect(await steer('second')).toBe('injected')
    await settle()
    const [, first, second] = query.inputs
    expect([first!.priority, second!.priority]).toEqual(['next', 'next'])
    query.emit({ ...first!, isReplay: true, session_id: query.sessionId } as SdkMessage)
    await expect(read[0]).resolves.toBe(true)

    await s.connection.cancel(sessionId)
    await expect(read[1]).resolves.toBe(false)
    expect(withdrawn).toEqual([second!.uuid])
    query.finish({ terminal_reason: 'aborted_streaming' })
    await turn.catch(() => {})
  })

  it('counts a message as read once its turn ran to the end', async () => {
    let query!: FakeQuery
    s.sdk.script = (q) => {
      query = q
      if (q.inputs.length === 1) q.running()
    }
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'start' }])
    await settle()
    let read!: Promise<boolean>
    await s.connection.steer(sessionId, [{ type: 'text', text: 'also' }], {
      betweenSteps: true,
      read: (told) => (read = told),
    })
    query.finish()
    await turn
    s.connection.close()
    await expect(read).resolves.toBe(true)
  })

  it('tells that a message was not read when its process ends', async () => {
    s.sdk.script = (q) => q.running()
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'start' }])
    turn.catch(() => {})
    await settle()
    let read!: Promise<boolean>
    await s.connection.steer(sessionId, [{ type: 'text', text: 'also' }], {
      betweenSteps: true,
      read: (told) => (read = told),
    })
    s.connection.close()
    await expect(read).resolves.toBe(false)
  })

  it('sends quick_reply with priority next when quick_reply_v1 is advertised, and resolves read on command_lifecycle started', async () => {
    s.sdk.init = { ...s.sdk.init, capabilities: ['quick_reply_v1'] }
    const quickSession = await s.connection.newSession('/repo')
    s.connection.register(quickSession.sessionId, new Target())
    let query!: FakeQuery
    s.sdk.script = (q) => {
      query = q
      if (q.inputs.length === 1) q.running()
    }
    const turn = s.connection.prompt(quickSession.sessionId, [{ type: 'text', text: 'start' }])
    await settle()
    const refs: string[] = []
    let read!: Promise<boolean>
    expect(
      await s.connection.steer(quickSession.sessionId, [{ type: 'text', text: 'check tests' }], {
        quickReply: true,
        onQuickReplySent: (ref) => refs.push(ref),
        read: (told) => (read = told),
      }),
    ).toBe('injected')
    await settle()
    expect(refs).toHaveLength(1)
    expect(query.inputs[1]).toMatchObject({
      priority: 'next',
      quick_reply: true,
      uuid: refs[0],
      message: { content: [{ type: 'text', text: 'check tests' }] },
    })

    // First turn completes without having consumed the steer: connection waits for the steer turn.
    query.emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      user_message_uuid: query.inputs[0]!.uuid,
      total_cost_usd: 0,
      usage: {},
      modelUsage: {},
      session_id: query.sessionId,
    } as SdkMessage)
    query.emit({
      type: 'command_lifecycle',
      command_uuid: refs[0]!,
      state: 'started',
      session_id: query.sessionId,
    } as SdkMessage)
    await expect(read).resolves.toBe(true)

    query.emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      user_message_uuid: refs[0]!,
      total_cost_usd: 0,
      usage: {},
      modelUsage: {},
      session_id: query.sessionId,
    } as SdkMessage)
    query.emit({
      type: 'system',
      subtype: 'session_state_changed',
      state: 'idle',
      session_id: query.sessionId,
    } as SdkMessage)
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('falls back to priority now without quick_reply when quick_reply_v1 is absent', async () => {
    let query!: FakeQuery
    s.sdk.script = (q) => {
      query = q
      if (q.inputs.length === 1) q.running()
    }
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'start' }])
    await settle()
    const refs: string[] = []
    expect(
      await s.connection.steer(sessionId, [{ type: 'text', text: 'also' }], {
        quickReply: true,
        onQuickReplySent: (ref) => refs.push(ref),
      }),
    ).toBe('injected')
    await settle()
    expect(refs).toEqual([])
    expect(query.inputs[1]).toMatchObject({ priority: 'now' })
    expect(query.inputs[1]!.quick_reply).toBeUndefined()
    query.finish()
    await turn
  })

  it('promotes an unread quick_reply steer to priority now, and skips when already read', async () => {
    s.sdk.init = { ...s.sdk.init, capabilities: ['quick_reply_v1'] }
    const quickSession = await s.connection.newSession('/repo')
    s.connection.register(quickSession.sessionId, new Target())
    let query!: FakeQuery
    let allowCancel = true
    const cancelledUuids: string[] = []
    s.sdk.script = (q) => {
      query = q
      if (q.inputs.length > 1) return
      q.running()
      Object.assign(q, {
        cancelAsyncMessage: async (uuid: string) => {
          cancelledUuids.push(uuid)
          return allowCancel
        },
      })
    }
    const turn = s.connection.prompt(quickSession.sessionId, [{ type: 'text', text: 'start' }])
    await settle()
    let sentRef = ''
    let read!: Promise<boolean>
    await s.connection.steer(quickSession.sessionId, [{ type: 'text', text: 'urgent change' }], {
      quickReply: true,
      onQuickReplySent: (ref) => (sentRef = ref),
      read: (told) => (read = told),
    })
    await settle()

    const promoted = await s.connection.promoteSteer!(quickSession.sessionId, sentRef)
    await settle()
    expect(cancelledUuids).toEqual([sentRef])
    expect(promoted.interrupted).toBe(true)
    expect(promoted.ref).toBeTruthy()
    expect(promoted.ref).not.toBe(sentRef)
    expect(query.inputs[2]).toMatchObject({
      priority: 'now',
      uuid: promoted.ref,
      message: { content: [{ type: 'text', text: 'urgent change' }] },
    })
    expect(query.inputs[2]!.quick_reply).toBeUndefined()
    await expect(read).resolves.toBe(true)

    // Second promote on an already-promoted ref does nothing.
    expect(await s.connection.promoteSteer!(quickSession.sessionId, sentRef)).toEqual({
      interrupted: false,
    })

    // When cancelAsyncMessage returns false (already read), no duplicate priority: 'now' is sent.
    allowCancel = false
    let secondRef = ''
    await s.connection.steer(quickSession.sessionId, [{ type: 'text', text: 'second' }], {
      quickReply: true,
      onQuickReplySent: (ref) => (secondRef = ref),
    })
    await settle()
    const countBefore = query.inputs.length
    expect(await s.connection.promoteSteer!(quickSession.sessionId, secondRef)).toEqual({
      interrupted: false,
    })
    expect(query.inputs).toHaveLength(countBefore)

    query.finish()
    await turn
  })

  it('backgrounds movable foreground commands on immediate steer only after queued and task_started', async () => {
    let query!: FakeQuery
    s.sdk.script = (q) => {
      query = q
      q.running()
    }
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'run long command' }])
    await settle()

    // Case 1: task_started arrived before steer (command already ran past the registration window).
    query.emit(
      {
        type: 'assistant',
        message: {
          id: 'm-bash-1',
          model: 'claude-opus-5',
          content: [
            { type: 'tool_use', id: 'tu-bash-1', name: 'Bash', input: { command: 'sleep 30' } },
          ],
        },
        parent_tool_use_id: null,
        uuid: 'a-1',
        session_id: sessionId,
      },
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-bash-1',
        tool_use_id: 'tu-bash-1',
        is_backgrounded: false,
        session_id: sessionId,
      },
    )
    await settle()

    expect(await s.connection.steer(sessionId, [{ type: 'text', text: 'status?' }])).toBe(
      'injected',
    )
    await settle()
    const firstSteer = query.inputs[1]!
    expect(firstSteer.priority).toBe('next')
    // Must wait for command_lifecycle: queued before calling backgroundTasks.
    expect(query.calls.filter((c) => c.method === 'backgroundTasks')).toEqual([])

    query.emit({
      type: 'command_lifecycle',
      command_uuid: firstSteer.uuid,
      state: 'queued',
      session_id: sessionId,
    })
    await settle()
    expect(query.calls.filter((c) => c.method === 'backgroundTasks')).toEqual([
      { method: 'backgroundTasks', args: ['tu-bash-1'] },
    ])

    // Tool result and steer replay clear tracking so steering during text streaming uses 'now'.
    query.emit(
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-bash-1', content: 'Running in bg' }],
        },
        parent_tool_use_id: null,
        session_id: sessionId,
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'status?' }] },
        parent_tool_use_id: null,
        isReplay: true,
        uuid: firstSteer.uuid,
        session_id: sessionId,
      },
    )
    await settle()

    // Case 2: steer arrives BEFORE task_started (command ran < 3s).
    query.emit({
      type: 'assistant',
      message: {
        id: 'm-bash-2',
        model: 'claude-opus-5',
        content: [
          {
            type: 'tool_use',
            id: 'tu-bash-2',
            name: 'PowerShell',
            input: { command: 'Start-Sleep 30' },
          },
        ],
      },
      parent_tool_use_id: null,
      uuid: 'a-2',
      session_id: sessionId,
    })
    await settle()

    expect(await s.connection.steer(sessionId, [{ type: 'text', text: 'interrupt early' }])).toBe(
      'injected',
    )
    await settle()
    const secondSteer = query.inputs[2]!
    expect(secondSteer.priority).toBe('next')

    query.emit({
      type: 'command_lifecycle',
      command_uuid: secondSteer.uuid,
      state: 'queued',
      session_id: sessionId,
    })
    await settle()
    // Still waiting for task_started.
    expect(query.calls.filter((c) => c.method === 'backgroundTasks')).toHaveLength(1)

    query.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'task-bash-2',
      tool_use_id: 'tu-bash-2',
      is_backgrounded: false,
      session_id: sessionId,
    })
    await settle()
    expect(query.calls.filter((c) => c.method === 'backgroundTasks')).toEqual([
      { method: 'backgroundTasks', args: ['tu-bash-1'] },
      { method: 'backgroundTasks', args: ['tu-bash-2'] },
    ])

    query.finish()
    await turn
  })

  it('backgrounds only top-level foreground subagents and leaves inner tasks and non-movable tools untouched', async () => {
    let query!: FakeQuery
    s.sdk.script = (q) => {
      query = q
      q.running()
    }
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'delegate' }])
    await settle()

    // Top-level foreground Agent plus an inner Bash command carrying parent_task_id.
    query.emit(
      {
        type: 'assistant',
        message: {
          id: 'm-agent',
          model: 'claude-opus-5',
          content: [{ type: 'tool_use', id: 'tu-agent', name: 'Agent', input: { prompt: 'work' } }],
        },
        parent_tool_use_id: null,
        uuid: 'a-agent',
        session_id: sessionId,
      },
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'agent-1',
        task_type: 'local_agent',
        tool_use_id: 'tu-agent',
        is_backgrounded: false,
        session_id: sessionId,
      },
      {
        type: 'assistant',
        message: {
          id: 'm-inner',
          model: 'claude-opus-5',
          content: [
            { type: 'tool_use', id: 'tu-inner', name: 'Bash', input: { command: 'sleep 20' } },
          ],
        },
        parent_tool_use_id: 'tu-agent',
        agent_id: 'agent-1',
        uuid: 'a-inner',
        session_id: sessionId,
      },
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'inner-bash-1',
        parent_task_id: 'agent-1',
        tool_use_id: 'tu-inner',
        is_backgrounded: false,
        session_id: sessionId,
      },
    )
    await settle()

    await s.connection.steer(sessionId, [{ type: 'text', text: 'also check docs' }])
    await settle()
    const agentSteer = query.inputs[1]!
    expect(agentSteer.priority).toBe('next')
    query.emit({
      type: 'command_lifecycle',
      command_uuid: agentSteer.uuid,
      state: 'queued',
      session_id: sessionId,
    })
    await settle()
    expect(query.calls.filter((c) => c.method === 'backgroundTasks')).toEqual([
      { method: 'backgroundTasks', args: ['tu-agent'] },
    ])

    // Finish subagent call, then run a non-movable MCP tool alongside Bash: must keep priority 'now'.
    query.emit(
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-agent', content: 'backgrounded' }],
        },
        parent_tool_use_id: null,
        session_id: sessionId,
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'also check docs' }] },
        parent_tool_use_id: null,
        isReplay: true,
        uuid: agentSteer.uuid,
        session_id: sessionId,
      },
      {
        type: 'assistant',
        message: {
          id: 'm-mixed',
          model: 'claude-opus-5',
          content: [
            { type: 'tool_use', id: 'tu-bash-mix', name: 'Bash', input: { command: 'sleep 20' } },
            { type: 'mcp_tool_use', id: 'tu-mcp', name: 'mcp__srv__slow', input: {} },
          ],
        },
        parent_tool_use_id: null,
        uuid: 'a-mixed',
        session_id: sessionId,
      },
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'bash-mix',
        tool_use_id: 'tu-bash-mix',
        is_backgrounded: false,
        session_id: sessionId,
      },
    )
    await settle()

    await s.connection.steer(sessionId, [{ type: 'text', text: 'abort mcp' }])
    await settle()
    expect(query.inputs[2]!.priority).toBe('now')
    expect(query.calls.filter((c) => c.method === 'backgroundTasks')).toHaveLength(1)

    // Once the non-movable MCP tool returns, only Bash remains -> next steer moves Bash to background.
    query.emit({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu-mcp', content: 'done' }],
      },
      parent_tool_use_id: null,
      session_id: sessionId,
    })
    await settle()

    await s.connection.steer(sessionId, [{ type: 'text', text: 'now move bash' }])
    await settle()
    const bashSteer = query.inputs[3]!
    expect(bashSteer.priority).toBe('next')
    query.emit({
      type: 'command_lifecycle',
      command_uuid: bashSteer.uuid,
      state: 'queued',
      session_id: sessionId,
    })
    await settle()
    expect(query.calls.filter((c) => c.method === 'backgroundTasks')).toEqual([
      { method: 'backgroundTasks', args: ['tu-agent'] },
      { method: 'backgroundTasks', args: ['tu-bash-mix'] },
    ])

    query.finish()
    await turn
  })

  it('keeps quick_reply and betweenSteps non-interrupting, while promoteSteer backgrounds foreground tasks', async () => {
    s.sdk.init = { ...s.sdk.init, capabilities: ['quick_reply_v1'] }
    const qrSession = await s.connection.newSession('/repo')
    s.connection.register(qrSession.sessionId, new Target())
    let query!: FakeQuery
    const cancelledUuids: string[] = []
    s.sdk.script = (q) => {
      query = q
      if (q.inputs.length > 1) return
      Object.assign(q, {
        cancelAsyncMessage: async (uuid: string) => {
          cancelledUuids.push(uuid)
          return true
        },
      })
      q.running()
    }
    const turn = s.connection.prompt(qrSession.sessionId, [{ type: 'text', text: 'build' }])
    await settle()

    query.emit(
      {
        type: 'assistant',
        message: {
          id: 'm-qr-bash',
          model: 'claude-opus-5',
          content: [
            { type: 'tool_use', id: 'tu-qr-bash', name: 'Bash', input: { command: 'sleep 30' } },
          ],
        },
        parent_tool_use_id: null,
        uuid: 'a-qr',
        session_id: qrSession.sessionId,
      },
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-qr-bash',
        tool_use_id: 'tu-qr-bash',
        is_backgrounded: false,
        session_id: qrSession.sessionId,
      },
    )
    await settle()

    // betweenSteps must not background foreground tasks.
    await s.connection.steer(qrSession.sessionId, [{ type: 'text', text: 'auto note' }], {
      betweenSteps: true,
    })
    await settle()
    query.emit({
      type: 'command_lifecycle',
      command_uuid: query.inputs[1]!.uuid,
      state: 'queued',
      session_id: qrSession.sessionId,
    })
    await settle()
    expect(query.calls.filter((c) => c.method === 'backgroundTasks')).toEqual([])

    // quick_reply must not background foreground tasks either.
    let qrRef = ''
    await s.connection.steer(qrSession.sessionId, [{ type: 'text', text: 'which port?' }], {
      quickReply: true,
      onQuickReplySent: (ref) => (qrRef = ref),
    })
    await settle()
    expect(query.inputs[2]).toMatchObject({ priority: 'next', quick_reply: true, uuid: qrRef })
    query.emit({
      type: 'command_lifecycle',
      command_uuid: qrRef,
      state: 'queued',
      session_id: qrSession.sessionId,
    })
    await settle()
    expect(query.calls.filter((c) => c.method === 'backgroundTasks')).toEqual([])

    // Clicking "Interrupt now" cancels the quick_reply steer, resends with 'next', and backgrounds Bash once queued.
    const promoted = await s.connection.promoteSteer!(qrSession.sessionId, qrRef)
    await settle()
    expect(cancelledUuids).toEqual([qrRef])
    expect(promoted.interrupted).toBe(true)
    expect(query.inputs[3]).toMatchObject({
      uuid: promoted.ref,
      priority: 'next',
      message: { content: [{ type: 'text', text: 'which port?' }] },
    })
    expect(query.inputs[3]!.quick_reply).toBeUndefined()
    expect(query.calls.filter((c) => c.method === 'backgroundTasks')).toEqual([])

    query.emit({
      type: 'command_lifecycle',
      command_uuid: promoted.ref!,
      state: 'queued',
      session_id: qrSession.sessionId,
    })
    await settle()
    expect(query.calls.filter((c) => c.method === 'backgroundTasks')).toEqual([
      { method: 'backgroundTasks', args: ['tu-qr-bash'] },
    ])

    query.finish()
    await turn
  })

  it('falls back to priority now when awaiting permission, SDK lacks backgroundTasks, or disabled; withdraws on cancel', async () => {
    let query!: FakeQuery
    const cancelledUuids: string[] = []
    s.sdk.script = (q) => {
      query = q
      if (q.inputs.length > 1) return
      Object.assign(q, {
        cancelAsyncMessage: async (uuid: string) => {
          cancelledUuids.push(uuid)
          return true
        },
      })
      q.running()
    }
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'run bash' }])
    await settle()

    // 1. Top-level Bash awaiting permission stays on priority 'now'.
    query.emit({
      type: 'assistant',
      message: {
        id: 'm-perm',
        model: 'claude-opus-5',
        content: [
          { type: 'tool_use', id: 'tu-perm', name: 'Bash', input: { command: 'sleep 30' } },
        ],
      },
      parent_tool_use_id: null,
      uuid: 'a-perm',
      session_id: sessionId,
    })
    await settle()

    const permPromise = query.options.canUseTool!(
      'Bash',
      { command: 'sleep 30' },
      { signal: new AbortController().signal, toolUseID: 'tu-perm' },
    )
    await settle()
    expect(target.asked).toHaveLength(1)

    await s.connection.steer(sessionId, [{ type: 'text', text: 'cancel pending perm' }])
    await settle()
    expect(query.inputs[1]!.priority).toBe('now')

    // Approve permission; now Bash is running and steer switches to 'next'.
    target.asked[0]!.answer({ optionId: 'allow' })
    await permPromise
    await settle()

    await s.connection.steer(sessionId, [{ type: 'text', text: 'move after approval' }])
    await settle()
    const movingUuid = query.inputs[2]!.uuid
    expect(query.inputs[2]!.priority).toBe('next')

    // 2. Cancelling the turn withdraws the unread moving steer and prevents late backgroundTasks.
    const cancelling = s.connection.cancel(sessionId)
    await settle()
    expect(cancelledUuids).toEqual([movingUuid])
    query.emit({
      type: 'system',
      subtype: 'task_started',
      task_id: 'task-late',
      tool_use_id: 'tu-perm',
      is_backgrounded: false,
      session_id: sessionId,
    })
    query.finish({ terminal_reason: 'aborted_tools' })
    await cancelling
    await turn
    expect(query.calls.filter((c) => c.method === 'backgroundTasks')).toEqual([])

    // 3. Older SDK without backgroundTasks falls back to priority 'now'.
    s.sdk.onBackgroundTasks = null
    const turn2 = s.connection.prompt(sessionId, [{ type: 'text', text: 'old sdk' }])
    await settle()
    query.emit({
      type: 'assistant',
      message: {
        id: 'm-old',
        model: 'claude-opus-5',
        content: [{ type: 'tool_use', id: 'tu-old', name: 'Bash', input: { command: 'sleep 30' } }],
      },
      parent_tool_use_id: null,
      uuid: 'a-old',
      session_id: sessionId,
    })
    await settle()
    await s.connection.steer(sessionId, [{ type: 'text', text: 'old sdk steer' }])
    await settle()
    expect(query.inputs[query.inputs.length - 1]!.priority).toBe('now')
    query.finish()
    await turn2

    // 4. CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 falls back to priority 'now'.
    const disabledSetup = await setup({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' })
    const disabledSession = await disabledSetup.connection.newSession('/repo')
    disabledSetup.connection.register(disabledSession.sessionId, new Target())
    let disabledQuery!: FakeQuery
    disabledSetup.sdk.script = (q) => {
      disabledQuery = q
      q.running()
    }
    const disabledTurn = disabledSetup.connection.prompt(disabledSession.sessionId, [
      { type: 'text', text: 'disabled bg' },
    ])
    await settle()
    disabledQuery.emit({
      type: 'assistant',
      message: {
        id: 'm-dis',
        model: 'claude-opus-5',
        content: [{ type: 'tool_use', id: 'tu-dis', name: 'Bash', input: { command: 'sleep 30' } }],
      },
      parent_tool_use_id: null,
      uuid: 'a-dis',
      session_id: disabledSession.sessionId,
    })
    await settle()
    await disabledSetup.connection.steer(disabledSession.sessionId, [{ type: 'text', text: 'now' }])
    await settle()
    expect(disabledQuery.inputs[1]!.priority).toBe('now')
    disabledQuery.finish()
    await disabledTurn
    disabledSetup.connection.close()
  })

  it('logs a warning cleanly if backgroundTasks rejects', async () => {
    const logged: { level: string; message: string }[] = []
    const warnSetup = await setup(
      {},
      {},
      {
        hooks: {
          traffic: () => {},
          account: () => {},
          ignored: () => {},
          log: (level, message) => logged.push({ level, message }),
        },
      },
    )
    warnSetup.sdk.onBackgroundTasks = async () => {
      throw new Error('background tasks disabled')
    }
    const warnSession = await warnSetup.connection.newSession('/repo')
    warnSetup.connection.register(warnSession.sessionId, new Target())
    let query!: FakeQuery
    warnSetup.sdk.script = (q) => {
      query = q
      q.running()
    }
    const turn = warnSetup.connection.prompt(warnSession.sessionId, [{ type: 'text', text: 'run' }])
    await settle()
    query.emit(
      {
        type: 'assistant',
        message: {
          id: 'm-err',
          model: 'claude-opus-5',
          content: [
            { type: 'tool_use', id: 'tu-err', name: 'Bash', input: { command: 'sleep 30' } },
          ],
        },
        parent_tool_use_id: null,
        uuid: 'a-err',
        session_id: warnSession.sessionId,
      },
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-err',
        tool_use_id: 'tu-err',
        is_backgrounded: false,
        session_id: warnSession.sessionId,
      },
    )
    await settle()
    await warnSetup.connection.steer(warnSession.sessionId, [{ type: 'text', text: 'steer' }])
    await settle()
    query.emit({
      type: 'command_lifecycle',
      command_uuid: query.inputs[1]!.uuid,
      state: 'queued',
      session_id: warnSession.sessionId,
    })
    await settle()
    expect(
      logged.some(
        (entry) =>
          entry.level === 'warn' &&
          entry.message.includes('tu-err') &&
          entry.message.includes('background tasks disabled'),
      ),
    ).toBe(true)
    query.finish()
    await turn
    warnSetup.connection.close()
  })

  it('gives a quiet note with the next tool result, and drops it with its turn', async () => {
    let query!: FakeQuery
    s.sdk.script = (q) => {
      query = q
      q.running()
    }
    const note = [{ type: 'text' as const, text: '<kettu-plan>\nOld\n</kettu-plan>' }]
    const quiet = { interSession: true, quiet: true }
    const toolEnds = (agent?: string) =>
      s.sdk.last.options.hooks!.PostToolUse![0]!.hooks[0]!(
        {
          hook_event_name: 'PostToolUse',
          session_id: sessionId,
          tool_name: 'Bash',
          tool_use_id: 'tool-1',
          ...(agent ? { agent_id: agent } : {}),
        },
        'tool-1',
        { signal: new AbortController().signal },
      )
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'start' }])
    await settle()
    expect(await s.connection.steer(sessionId, note, quiet)).toBe('injected')
    await settle()
    // No message goes in, which would stop the tool.
    expect(query.inputs).toHaveLength(1)
    expect(await toolEnds('subagent-1')).toEqual({})
    expect(await toolEnds()).toEqual({
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: note[0]!.text },
    })
    expect(await toolEnds()).toEqual({})
    await s.connection.steer(sessionId, note, quiet)
    query.finish()
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    const next = s.connection.prompt(sessionId, [{ type: 'text', text: 'next' }])
    await settle()
    expect(await toolEnds()).toEqual({})
    query.finish()
    await next
  })

  it('interrupts a turn that is stopped, which ends cancelled', async () => {
    s.sdk.script = (query) => query.running()
    s.sdk.onInterrupt = (query) => query.finish({ terminal_reason: 'aborted_streaming' })
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'long' }])
    await settle()
    await s.connection.cancel(sessionId)
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(s.sdk.last.calls.map((call) => call.method)).toContain('interrupt')
  })

  it('ends a stopped turn at its result while background subagents keep Claude Code busy', async () => {
    s.sdk.script = (query) => query.running()
    // A stop spares background agents: the aborted result comes, the idle state does not.
    s.sdk.onInterrupt = (query) =>
      query.emit({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        stop_reason: null,
        terminal_reason: 'aborted_streaming',
        total_cost_usd: 0,
        usage: {},
        modelUsage: {},
        session_id: query.sessionId,
      } as SdkMessage)
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'long' }])
    await settle()
    await s.connection.cancel(sessionId)
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' })
    s.sdk.script = (query) => {
      query.running()
      query.finish()
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'next' }]),
    ).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('fails the running turn when Claude Code ends, and opens it again for the next', async () => {
    s.sdk.script = (query) => {
      query.running()
      query.close()
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }]),
    ).rejects.toBeInstanceOf(AgentRequestError)
    s.sdk.script = new FakeClaudeSdk().script
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }]),
    ).resolves.toMatchObject({
      stopReason: 'end_turn',
    })
  })

  it('takes a failed authentication as a sign-in Claude Code needs', async () => {
    s.sdk.script = (query) => {
      query.running()
      query.emit({
        type: 'assistant',
        message: {
          id: 'msg_y',
          model: '<synthetic>',
          content: [{ type: 'text', text: 'Failed to authenticate. API Error: 401' }],
        },
        parent_tool_use_id: null,
        error: 'authentication_failed',
        uuid: 'u-y',
        session_id: query.sessionId,
      } as SdkMessage)
      query.finish({ is_error: true, result: 'Failed to authenticate. API Error: 401' })
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }]),
    ).rejects.toMatchObject({ kind: 'auth_required' })
  })

  it('does not classify HTTP 403 quota_exceeded or rate_limit gateway errors as auth_required (#6675)', async () => {
    const quotaError =
      'API Error: 403 https://gateway.example.com: {"error":{"code":"group_daily_quota_exceeded","type":"quota_exceeded"}} (HTTP 403)'
    s.sdk.script = (query) => {
      query.running()
      query.emit({
        type: 'assistant',
        message: {
          id: 'msg_q1',
          model: '<synthetic>',
          content: [{ type: 'text', text: quotaError }],
        },
        parent_tool_use_id: null,
        error: 'authentication_failed',
        uuid: 'u-q1',
        session_id: query.sessionId,
      } as SdkMessage)
      query.finish({ is_error: true, result: quotaError })
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }]),
    ).rejects.toMatchObject({ kind: 'agent_error', message: quotaError })

    // Also verify the ended() fallback path when the stream closes without a result message.
    const rateLimitError =
      'API Error: 403 https://gateway.example.com: {"error":{"code":"rate_limit_exceeded","type":"rate_limit_error"}} (HTTP 403)'
    s.sdk.script = (query) => {
      query.running()
      query.emit({
        type: 'assistant',
        message: {
          id: 'msg_q2',
          model: '<synthetic>',
          content: [{ type: 'text', text: rateLimitError }],
        },
        parent_tool_use_id: null,
        error: 'authentication_failed',
        uuid: 'u-q2',
        session_id: query.sessionId,
      } as SdkMessage)
      query.close()
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }]),
    ).rejects.toMatchObject({ kind: 'agent_error', message: rateLimitError })
  })

  it('fails a turn a gateway refuses without asking for a sign-in, and goes on after (#10148)', async () => {
    const env = {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
      ANTHROPIC_AUTH_TOKEN: 'token',
    }
    const behind = await setup(env)
    const opened = await behind.connection.newSession('/repo', {})
    behind.connection.register(opened.sessionId, new Target())
    const refuse = (text: string) => {
      behind.sdk.script = (query) => {
        query.running()
        query.emit({
          type: 'assistant',
          message: { id: 'msg_g', model: '<synthetic>', content: [{ type: 'text', text }] },
          parent_tool_use_id: null,
          error: 'authentication_failed',
          uuid: 'u-g',
          session_id: query.sessionId,
        } as SdkMessage)
        query.finish({ is_error: true, result: text })
      }
      return behind.connection.prompt(opened.sessionId, [{ type: 'text', text: 'Hi' }])
    }
    const quota =
      'API Error: 403 <provider>: Not enough quota to pre-consume for this request: ¥0.40 remaining, ¥0.45 required (request id: <request-id>) (HTTP 403, new_api_error)'
    await expect(refuse(quota)).rejects.toMatchObject({
      kind: 'agent_error',
      message: quota,
      data: { reason: 'out_of_credit' },
    })
    await expect(refuse('API Error: 403 Forbidden')).rejects.toMatchObject({
      kind: 'agent_error',
      data: { reason: 'provider_key' },
    })
    await expect(refuse('Not logged in · Please run /login')).rejects.toMatchObject({
      kind: 'auth_required',
    })
    behind.sdk.script = new FakeClaudeSdk().script
    await expect(
      behind.connection.prompt(opened.sessionId, [{ type: 'text', text: 'Hi' }]),
    ).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('completes normally when a false is_error result repeats a completed assistant reply (#7739)', async () => {
    const reply = [
      '## Summary',
      '',
      '- Updated the parser.',
      '- Verified edge cases (including `Not logged in · Please run /login` docs).',
    ].join('\n')

    // 1. Standard non-synthetic assistant reply + result(subtype=success, is_error=true, result=reply).
    s.sdk.script = (query) => {
      query.running()
      query.emit(assistant(query, 'msg_normal_1', [{ type: 'text', text: reply }]))
      query.finish({
        subtype: 'success',
        is_error: true,
        result: `${reply.replace(/\n/g, '\r\n')}\r\n`,
        stop_reason: 'end_turn',
        terminal_reason: 'completed',
      })
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Summarize changes' }]),
    ).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(target.entries()).toMatchObject([
      { kind: 'agent', id: 'm:msg_normal_1', markdown: reply },
    ])

    // 2. Multi-step turn: tool call + failed tool_result -> final completed assistant reply with false is_error.
    const finalReply = 'Recovered after reading the fallback file.'
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        assistant(query, 'msg_step_1', [
          { type: 'text', text: 'Checking config...' },
          { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/repo/missing.ts' } },
        ]),
        toolResult(query, 'tu_1', 'ENOENT', true),
        assistant(query, 'msg_step_2', [{ type: 'thinking', thinking: 'Using fallback' }]),
        assistant(query, 'msg_step_2', [{ type: 'text', text: finalReply }]),
      )
      query.finish({
        subtype: 'success',
        is_error: true,
        result: finalReply,
        stop_reason: null,
      })
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Check config' }]),
    ).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(target.entries().at(-1)).toMatchObject({
      kind: 'agent',
      id: 'm:msg_step_2#agent',
      markdown: finalReply,
    })

    // 3. Streamed-only multi-block normal reply with false is_error (no assistant envelope).
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        {
          type: 'stream_event',
          event: {
            type: 'message_start',
            message: { id: 'msg_stream_1', model: 'claude-sonnet-5' },
          },
          parent_tool_use_id: null,
          session_id: query.sessionId,
        } as SdkMessage,
        {
          type: 'stream_event',
          event: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          },
          parent_tool_use_id: null,
          session_id: query.sessionId,
        } as SdkMessage,
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'First block' },
          },
          parent_tool_use_id: null,
          session_id: query.sessionId,
        } as SdkMessage,
        {
          type: 'stream_event',
          event: { type: 'content_block_stop', index: 0 },
          parent_tool_use_id: null,
          session_id: query.sessionId,
        } as SdkMessage,
        {
          type: 'stream_event',
          event: {
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'text', text: '' },
          },
          parent_tool_use_id: null,
          session_id: query.sessionId,
        } as SdkMessage,
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'text_delta', text: 'Second block' },
          },
          parent_tool_use_id: null,
          session_id: query.sessionId,
        } as SdkMessage,
        {
          type: 'stream_event',
          event: { type: 'content_block_stop', index: 1 },
          parent_tool_use_id: null,
          session_id: query.sessionId,
        } as SdkMessage,
      )
      query.finish({
        subtype: 'success',
        is_error: true,
        result: 'First block\n\nSecond block',
        stop_reason: 'end_turn',
        terminal_reason: 'completed',
      })
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Stream two blocks' }]),
    ).resolves.toMatchObject({ stopReason: 'end_turn' })

    // 4. collect() also resolves cleanly when result repeats the completed normal reply with is_error.
    s.sdk.script = (query) => {
      query.running()
      query.emit(assistant(query, 'msg_collect_1', [{ type: 'text', text: 'Collected answer' }]))
      query.finish({
        subtype: 'success',
        is_error: true,
        result: 'Collected answer',
        stop_reason: 'end_turn',
      })
    }
    await expect(s.connection.collect(sessionId, 'Collect')).resolves.toEqual(['Collected answer'])
  })

  it('still rejects genuine Claude Code errors even when assistant output preceded the result (#7739)', async () => {
    // 1. Synthetic local command / error message without assistant.error field.
    s.sdk.script = (query) => {
      query.running()
      query.emit({
        type: 'assistant',
        message: {
          id: 'msg_syn_err',
          model: '<synthetic>',
          content: [{ type: 'text', text: 'Unknown skill: nope' }],
        },
        parent_tool_use_id: null,
        uuid: 'u-syn-err',
        session_id: query.sessionId,
      } as SdkMessage)
      query.finish({
        subtype: 'success',
        is_error: true,
        result: 'Unknown skill: nope',
        stop_reason: 'stop_sequence',
      })
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: '/nope' }]),
    ).rejects.toMatchObject({ kind: 'agent_error', message: 'Unknown skill: nope' })

    // 2. Non-synthetic assistant message explicitly tagged with assistant.error.
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        assistant(query, 'msg_explicit_err', [{ type: 'text', text: 'Upstream overloaded' }], {
          error: 'server_error',
        }),
      )
      query.finish({
        subtype: 'success',
        is_error: true,
        result: 'Upstream overloaded',
        stop_reason: 'end_turn',
      })
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Try again' }]),
    ).rejects.toMatchObject({ kind: 'agent_error', message: 'Upstream overloaded' })

    // 3. Real assistant reply followed by a different error string in result.
    s.sdk.script = (query) => {
      query.running()
      query.emit(assistant(query, 'msg_before_err', [{ type: 'text', text: 'Working on it.' }]))
      query.finish({
        subtype: 'success',
        is_error: true,
        result: 'API Error: 503 Service Unavailable',
        stop_reason: 'end_turn',
      })
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Run' }]),
    ).rejects.toMatchObject({ kind: 'agent_error', message: 'API Error: 503 Service Unavailable' })

    // 4. Real assistant reply followed by error_during_execution or non-empty errors[].
    s.sdk.script = (query) => {
      query.running()
      query.emit(assistant(query, 'msg_exec_err', [{ type: 'text', text: 'Done.' }]))
      query.finish({
        subtype: 'success',
        is_error: true,
        result: 'Done.',
        errors: ['Stop hook failed'],
        stop_reason: 'end_turn',
      })
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Run' }]),
    ).rejects.toMatchObject({ kind: 'agent_error', message: 'Done.' })

    // 5. Real assistant reply with non-completed terminal_reason, tool_use stop_reason, or api_error_status.
    s.sdk.script = (query) => {
      query.running()
      query.emit(assistant(query, 'msg_term_err', [{ type: 'text', text: 'Partial reply' }]))
      query.finish({
        subtype: 'success',
        is_error: true,
        result: 'Partial reply',
        stop_reason: 'end_turn',
        terminal_reason: 'blocking_limit',
      })
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Run' }]),
    ).rejects.toMatchObject({ kind: 'agent_error', message: 'Partial reply' })

    s.sdk.script = (query) => {
      query.running()
      query.emit(assistant(query, 'msg_api_status', [{ type: 'text', text: 'Partial reply' }]))
      query.finish({
        subtype: 'success',
        is_error: true,
        result: 'Partial reply',
        stop_reason: 'end_turn',
        terminal_reason: 'completed',
        api_error_status: 500,
      } as Partial<Extract<SdkMessage, { type: 'result' }>>)
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Run' }]),
    ).rejects.toMatchObject({ kind: 'agent_error', message: 'Partial reply' })

    // 6. Real assistant message that invoked a client tool (never produced a final reply after tool_use).
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        assistant(query, 'msg_tool_only', [
          { type: 'text', text: 'Running command...' },
          { type: 'tool_use', id: 'tu_fail', name: 'Bash', input: { command: 'exit 1' } },
        ]),
      )
      query.finish({
        subtype: 'success',
        is_error: true,
        result: 'Running command...',
        stop_reason: 'end_turn',
      })
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Run bash' }]),
    ).rejects.toMatchObject({ kind: 'agent_error', message: 'Running command...' })

    // 7. Steered turn: aborted pre-steer reply must not suppress a post-steer error result.
    let activeQuery!: FakeQuery
    let startedSteeredTurn = false
    s.sdk.script = (query) => {
      activeQuery = query
      if (!startedSteeredTurn) {
        startedSteeredTurn = true
        query.running()
        query.emit(assistant(query, 'msg_pre_steer', [{ type: 'text', text: 'Pre-steer reply' }]))
      }
    }
    const steered = s.connection.prompt(sessionId, [{ type: 'text', text: 'Start' }])
    await settle()
    await s.connection.steer(sessionId, [{ type: 'text', text: 'Redirect' }])
    await settle()
    activeQuery.emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Pre-steer reply',
      stop_reason: null,
      terminal_reason: 'aborted_streaming',
      total_cost_usd: 0,
      usage: {},
      modelUsage: {},
      session_id: activeQuery.sessionId,
    } as SdkMessage)
    activeQuery.finish({
      subtype: 'success',
      is_error: true,
      result: 'Pre-steer reply',
      stop_reason: 'end_turn',
    })
    await expect(steered).rejects.toMatchObject({
      kind: 'agent_error',
      message: 'Pre-steer reply',
    })

    // 8. Helper edge cases: tool_use stop_reason, non-success subtype, empty result.
    const replyState = {
      messageId: 'm1',
      blocks: ['Done.'],
      lastFrameBlocks: ['Done.'],
      streamedBlocks: [],
      hasToolUse: false,
    }
    const baseResult = {
      type: 'result' as const,
      subtype: 'success',
      is_error: true,
      result: 'Done.',
      stop_reason: 'end_turn',
      terminal_reason: 'completed',
      total_cost_usd: 0,
      usage: {},
      modelUsage: {},
      session_id: sessionId,
    }
    expect(isFalseErrorClaudeResult(baseResult, replyState, null)).toBe(true)
    expect(
      isFalseErrorClaudeResult({ ...baseResult, stop_reason: 'tool_use' }, replyState, null),
    ).toBe(false)
    expect(
      isFalseErrorClaudeResult(
        { ...baseResult, subtype: 'error_during_execution' },
        replyState,
        null,
      ),
    ).toBe(false)
    expect(isFalseErrorClaudeResult({ ...baseResult, result: '   ' }, replyState, null)).toBe(false)
    expect(isFalseErrorClaudeResult(baseResult, replyState, 'server_error')).toBe(false)
    expect(isFalseErrorClaudeResult(baseResult, null, null)).toBe(false)
  })

  describe('a request the safeguards refuse (#9046)', () => {
    // The messages, their order and their fields are what Claude Code 2.1.354 and 2.1.355 send.
    const system = (query: FakeQuery, subtype: string, fields: Record<string, unknown>) =>
      ({ type: 'system', subtype, session_id: query.sessionId, ...fields }) as SdkMessage
    const half = (query: FakeQuery, id: string) =>
      assistant(query, id, [{ type: 'text', text: 'Half a rep' }])
    const retry = (query: FakeQuery) =>
      [
        system(query, 'informational', {
          level: 'notice',
          content: "Opus 5.6's safeguards stopped the response above",
        }),
        {
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text: 'Your response was stopped' }] },
          parent_tool_use_id: null,
          isSynthetic: true,
          refusal_retry: true,
          session_id: query.sessionId,
        },
      ] as SdkMessage[]
    const fallback = (query: FakeQuery, fields: Record<string, unknown> = {}) =>
      system(query, 'model_refusal_fallback', {
        trigger: 'refusal',
        direction: 'retry',
        scope: 'session',
        original_model: 'claude-opus-5-6',
        fallback_model: 'claude-opus-5-5',
        api_refusal_category: 'frontier_llm',
        api_refusal_explanation: 'The API explains.',
        content: 'Opus 5.5 is answering instead.',
        ...fields,
      })
    const ask = () => s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    const notices = () => target.entries().filter((entry) => entry.kind === 'notice')
    const model = () => target.thread.session.config.find((option) => option.id === 'model')?.value

    const denial = { tool_name: 'Read', tool_use_id: 't1', auto_mode_unchecked: 'no_verdict' }
    const unchecked = {
      is_error: true,
      result: 'Recovered reply',
      errors: ['Auto mode could not check Read. [auto_mode_unchecked]'],
      permission_denials: [denial],
      terminal_reason: 'completed',
    }
    const answer = (query: FakeQuery) =>
      assistant(query, 'answer', [{ type: 'text', text: unchecked.result }])

    it.each([false, true])(
      'keeps earlier failures across retries (another failure: %s)',
      async (again) => {
        s.sdk.script = (query) => {
          query.running()
          const denials = [denial]
          query.emit(toolResult(query, 't1', 'No check', true), ...retry(query))
          if (again) {
            query.emit(
              toolResult(query, 't2', 'No check', true),
              toolResult(query, 't3', 'No check', true),
            )
            denials.push(
              { ...denial, tool_use_id: 't2', tool_name: 'Edit' },
              { ...denial, tool_use_id: 't3' },
            )
          }
          query.emit(...retry(query), answer(query))
          query.finish({ ...unchecked, permission_denials: denials })
        }
        await expect(ask()).resolves.toMatchObject({ stopReason: 'end_turn' })
        expect(notices().filter((n) => n.severity === 'warning')).toMatchObject([
          { title: expect.stringContaining(again ? 'Read, Edit' : 'Read') },
        ])
        expect(notices().at(-1)?.title?.match(/Read/g)).toHaveLength(1)
      },
    )

    it.each(['idle', 'success', 'error'])(
      'reports skipped tools before a pending steer (%s)',
      async (next) => {
        const client = await setup({}, {}, {}, { steerIdleGraceMs: next === 'idle' ? 50 : 5_000 })
        const view = new Target()
        const { sessionId: id } = await client.connection.newSession('/repo')
        client.connection.register(id, view)
        try {
          let query!: FakeQuery
          client.sdk.script = (q) => {
            query = q
            if (q.inputs.length === 1) q.running()
          }
          const turn = client.connection.prompt(id, [{ type: 'text', text: 'Original task' }])
          await settle()
          const first = query.inputs[0]!.uuid
          expect(await client.connection.steer(id, [{ type: 'text', text: 'Redirect' }])).toBe(
            'injected',
          )
          await settle()
          const second = query.inputs[1]!.uuid
          query.emit(toolResult(query, 't1', 'No check', true), ...retry(query), answer(query))
          query.finish({ ...unchecked, user_message_uuid: first, user_message_uuids: [first] })
          await settle()
          if (next !== 'idle') {
            query.running()
            const text = next === 'success' ? 'Done' : unchecked.result
            query.emit(assistant(query, 'next', [{ type: 'text', text }]))
            query.finish({
              ...(next === 'error' ? unchecked : { result: text }),
              user_message_uuid: second,
              user_message_uuids: [second],
            })
          }
          if (next === 'error') await expect(turn).rejects.toMatchObject({ kind: 'agent_error' })
          else await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
          expect(
            view.entries().filter((e) => e.kind === 'notice' && e.severity === 'warning'),
          ).toMatchObject([{ title: expect.stringContaining('Read') }])
        } finally {
          client.connection.close()
        }
      },
    )

    it.each(['hidden', 'collect', 'answer'])(
      'keeps unchecked errors on a %s request',
      async (kind) => {
        s.sdk.script = (query) => {
          query.running()
          query.emit(toolResult(query, 't1', 'No check', true), ...retry(query), answer(query))
          query.finish(unchecked)
        }
        const prompt = [{ type: 'text' as const, text: 'Hi' }]
        if (kind === 'hidden') {
          const hidden = await s.connection.newSession('/repo', { hidden: 'sample' })
          await expect(s.connection.prompt(hidden.sessionId, prompt)).rejects.toMatchObject({
            kind: 'agent_error',
          })
        } else if (kind === 'answer') {
          await expect(
            s.connection.answerQuestion!('/repo', prompt, () => {}, new AbortController().signal),
          ).rejects.toMatchObject({ kind: 'agent_error' })
        } else {
          await expect(s.connection.collect(sessionId, 'Collect')).rejects.toMatchObject({
            kind: 'agent_error',
          })
        }
      },
    )

    it.each([{ isReplay: true }, { agent_id: 'child' }, { parent_tool_use_id: 'parent' }, {}])(
      'does not count a replay, nested call or successful result as a failed call (%j)',
      async (fields) => {
        s.sdk.script = (query) => {
          query.running()
          const call = toolResult(query, 't1', 'Result', Object.keys(fields).length > 0)
          query.emit({ ...call, ...fields } as SdkMessage, ...retry(query), answer(query))
          query.finish(unchecked)
        }
        await expect(ask()).rejects.toMatchObject({ kind: 'agent_error' })
      },
    )

    it.each(['no_verdict', 'no_check_in_session'])(
      'keeps the reply after a retry and warns about the skipped tool (%s)',
      async (reason) => {
        s.sdk.script = (query) => {
          query.running()
          query.emit(
            assistant(query, 'blocked', [
              { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/repo/a' } },
            ]),
            toolResult(query, 't1', 'No check', true),
            ...retry(query),
            answer(query),
          )
          query.finish({
            ...unchecked,
            permission_denials: [{ ...denial, auto_mode_unchecked: reason }],
          })
        }
        expect(await ask()).toMatchObject({ stopReason: 'end_turn' })
        expect(target.entries().filter((e) => e.kind === 'agent')).toMatchObject([
          { markdown: unchecked.result },
        ])
        expect(target.entries()).toContainEqual(
          expect.objectContaining({ kind: 'tool', status: 'failed' }),
        )
        expect(notices()).toMatchObject([
          { severity: 'info' },
          { severity: 'warning', title: expect.stringContaining('Read') },
        ])
      },
    )

    it.each([
      ['another error', { errors: [...unchecked.errors, 'Network error'] }],
      ['an unmarked error', { errors: ['Network error'] }],
      ['an incomplete turn', { terminal_reason: 'api_error' }],
      ['different text', { result: 'A real error' }],
      ['an explicit denial', { permission_denials: [{ tool_name: 'Read', tool_use_id: 't1' }] }],
      ['an invalid tool name', { permission_denials: [{ ...denial, tool_name: 'Read\nEdit' }] }],
      ['an unrelated call', { permission_denials: [{ ...denial, tool_use_id: 't2' }] }],
      [
        'a mixed denial',
        { permission_denials: [denial, { ...denial, auto_mode_unchecked: 'nobody_to_ask' }] },
      ],
      ['no permission metadata', { permission_denials: [] }],
      ['a tool stop', { stop_reason: 'tool_use' }],
      ['an HTTP error', { api_error_status: 503 }],
    ])('still fails a retry with %s', async (_, change) => {
      s.sdk.script = (query) => {
        query.running()
        query.emit(toolResult(query, 't1', 'No check', true), ...retry(query), answer(query))
        query.finish({ ...unchecked, ...change })
      }
      await expect(ask()).rejects.toMatchObject({ kind: 'agent_error' })
    })

    it.each(['no retry', 'a later denial', 'no new reply'])(
      'does not suppress an unchecked call with %s',
      async (scenario) => {
        s.sdk.script = (query) => {
          query.running()
          const failed = toolResult(query, 't1', 'No check', true)
          if (scenario === 'no retry') query.emit(failed, answer(query))
          if (scenario === 'a later denial') query.emit(...retry(query), failed, answer(query))
          if (scenario === 'no new reply') query.emit(failed, answer(query), ...retry(query))
          query.finish(unchecked)
        }
        await expect(ask()).rejects.toMatchObject({ kind: 'agent_error' })
      },
    )

    it.each([{ isReplay: true }, { agent_id: 'child' }, { parent_tool_use_id: 'parent' }])(
      'ignores a retry marker from another context (%j)',
      async (fields) => {
        s.sdk.script = (query) => {
          query.running()
          const marker = retry(query).at(-1)!
          query.emit(
            toolResult(query, 't1', 'No check', true),
            { ...marker, ...fields },
            answer(query),
          )
          query.finish(unchecked)
        }
        await expect(ask()).rejects.toMatchObject({ kind: 'agent_error' })
      },
    )

    it('says which model took over and why, and shows it as the session model', async () => {
      s.sdk.script = (query) => {
        query.running()
        query.emit(half(query, 'half_1'), ...retry(query), half(query, 'half_2'), fallback(query))
        query.emit(assistant(query, 'answer', [{ type: 'text', text: 'Answer' }]))
        query.finish()
      }
      expect(await ask()).toMatchObject({ stopReason: 'end_turn' })
      expect(target.entries().map((entry) => entry.kind)).toEqual([
        'agent',
        'notice',
        'agent',
        'notice',
        'agent',
      ])
      expect(notices()).toMatchObject([
        { severity: 'info', title: expect.stringContaining('trying once more') },
        {
          severity: 'info',
          title: 'Claude switched from Opus 5.6 to Opus 5.5',
          description:
            'Reason: safeguards flagged it as large language model development.\n\n' +
            'The API explains.\n\nOpus 5.5 is answering instead.',
          after: 'm:half_2',
        },
      ])
      expect(model()).toBe('claude-opus-5-5')
      expect((await s.connection.resumeSession(sessionId, '/repo')).config).toContainEqual(
        expect.objectContaining({ id: 'model', value: 'claude-opus-5-5' }),
      )
    })

    it('takes the replies back that Claude Code takes back (#6090)', async () => {
      s.sdk.script = (query) => {
        query.running()
        query.emit(half(query, 'half_1'), ...retry(query), half(query, 'half_2'))
        query.emit(fallback(query, { retracted_message_uuids: ['uuid-half_2', 'unknown', 7] }))
        query.finish()
      }
      await ask()
      expect(target.effects.filter((effect) => effect.kind === 'retract')).toEqual([
        { kind: 'retract', entryIds: ['m:half_2'] },
      ])
    })

    it('keeps the session model when only one answer came from another model', async () => {
      const before = model()
      s.sdk.script = (query) => {
        query.running()
        query.emit(fallback(query, { scope: 'local' }))
        query.finish()
      }
      await ask()
      expect(notices()).toMatchObject([
        { title: 'Opus 5.5 answered this once instead of Opus 5.6' },
      ])
      expect(model()).toBe(before)
    })

    it.each(['brand_new', '', null, undefined, 7])(
      'words the category %j it does not know in general terms',
      async (category) => {
        s.sdk.script = (query) => {
          query.running()
          query.emit(
            fallback(query, {
              scope: undefined,
              original_model: 'vendor/model-x',
              api_refusal_category: category,
              api_refusal_explanation: null,
              content: '',
            }),
          )
          query.finish()
        }
        await ask()
        expect(notices()).toMatchObject([
          {
            title: 'Claude switched from vendor/model-x to Opus 5.5',
            description: "Reason: Claude's safeguards flagged it.",
          },
        ])
        expect(model()).toBe('claude-opus-5-5')
      },
    )

    it('shows what Claude Code says when no model takes over, then its reminder', async () => {
      const refused = (query: FakeQuery) => {
        query.emit({
          type: 'assistant',
          message: {
            id: 'syn',
            model: '<synthetic>',
            stop_reason: 'refusal',
            content: [{ type: 'text', text: 'API Error: Start a new session.' }],
          },
          parent_tool_use_id: null,
          uuid: 'u-syn',
          error: 'invalid_request',
          session_id: query.sessionId,
        } as SdkMessage)
        query.finish({ is_error: true, stop_reason: 'refusal', terminal_reason: 'api_error' })
      }
      s.sdk.script = (query) => {
        query.running()
        query.emit(
          system(query, 'model_refusal_no_fallback', {
            original_model: 'claude-opus-5-6',
            api_refusal_category: 'reasoning_extraction',
            api_refusal_explanation: null,
            content: '',
          }),
        )
        refused(query)
      }
      expect(await ask()).toMatchObject({ stopReason: 'refusal' })
      const declined = {
        severity: 'warning',
        title: "Claude's safeguards stopped this request",
        description:
          "Reason: safeguards flagged it as asking for Claude's internal reasoning.\n\n" +
          'Start a new session.',
      }
      expect(notices()).toMatchObject([declined])

      s.sdk.script = (query) => {
        query.running()
        query.emit(
          system(query, 'informational', {
            level: 'warning',
            tag: 'blocked_prompt_withdrawn',
            content: 'Claude no longer sees what you sent.',
          }),
        )
        // An older Claude Code sends only its own message.
        refused(query)
      }
      expect(await ask()).toMatchObject({ stopReason: 'refusal' })
      expect(notices()).toMatchObject([
        declined,
        { severity: 'warning', title: 'Claude no longer sees what you sent.' },
        {
          severity: 'warning',
          description: "Reason: Claude's safeguards flagged it.\n\nStart a new session.",
        },
      ])
    })
  })

  it('deletes a session once its Claude Code has exited, which writes it last', async () => {
    s.sdk.exitOnClose = false
    const deleted = s.connection.deleteSession(sessionId)
    await settle()
    expect(s.sdk.calls.map((call) => call.method)).not.toContain('deleteSession')
    s.children[0]!.emit('exit', 0)
    await deleted
    expect(s.sdk.calls.find((call) => call.method === 'deleteSession')?.args).toEqual([
      sessionId,
      { dir: '/repo' },
    ])
  })

  it('sets the options through the query, sending ultracode again with the effort', async () => {
    const query = s.sdk.last
    await s.connection.setConfigOption(sessionId, '__ultracode', true)
    let config = await s.connection.setConfigOption(sessionId, 'effort', 'low')
    expect(config.find((option) => option.id === 'effort')?.value).toBe('low')
    await s.connection.setConfigOption(sessionId, 'effort', 'default')
    config = await s.connection.setConfigOption(sessionId, 'model', 'haiku')
    expect(config.map((option) => option.id)).toEqual(['mode', 'model', '__ultracode'])
    await s.connection.setConfigOption(sessionId, 'mode', 'plan')
    expect(query.calls.filter((call) => call.method !== 'initializationResult')).toEqual([
      { method: 'applyFlagSettings', args: [{ ultracode: true }] },
      { method: 'applyFlagSettings', args: [{ effortLevel: 'low', ultracode: true }] },
      { method: 'applyFlagSettings', args: [{ effortLevel: null, ultracode: true }] },
      { method: 'setModel', args: ['haiku'] },
      { method: 'setPermissionMode', args: ['plan'] },
    ])
    await expect(s.connection.setConfigOption(sessionId, 'mode', 'nope')).rejects.toBeInstanceOf(
      AgentRequestError,
    )
  })

  it('takes the model the user switches to in Claude Code, by /model or its picker', async () => {
    const switched = s.sdk.last.options.hooks?.PostModelSwitch?.[0]?.hooks[0]
    expect(switched).toBeDefined()
    const signal = new AbortController().signal
    const fire = (requested: string | null, source: PostModelSwitchHookInput['source']) =>
      switched!(
        {
          hook_event_name: 'PostModelSwitch',
          session_id: sessionId,
          requested_model: requested,
          source,
        },
        undefined,
        { signal },
      )
    const model = (config: readonly ConfigOption[]) =>
      config.find((option) => option.id === 'model')

    await fire('haiku', 'command')
    expect(model(target.thread.session.config)?.value).toBe('haiku')
    expect(model((await s.connection.resumeSession(sessionId, '/repo')).config)?.value).toBe(
      'haiku',
    )
    await fire('claude-fable-5-2', 'picker')
    expect(model(target.thread.session.config)).toMatchObject({
      value: 'claude-fable-5-2',
      choices: expect.arrayContaining([
        { value: 'claude-fable-5-2', name: 'claude-fable-5-2', modelId: 'claude-fable-5-2' },
      ]),
    })
    await fire(null, 'command')
    expect(model(target.thread.session.config)?.value).toBe('default')
    // Kettu's own setModel sets the choice itself, and a fallback is not the user's choice.
    await fire('opus', 'sdk')
    await fire('opus', 'auto')
    expect(model(target.thread.session.config)?.value).toBe('default')
  })

  /** Claude Code runs a turn of its own, as when a command it ran in the background ends. */
  function wake(query: FakeQuery): void {
    query.running()
    query.emit({
      type: 'user',
      message: { role: 'user', content: '<task-notification>done</task-notification>' },
      parent_tool_use_id: null,
      origin: { kind: 'task-notification' },
      isReplay: true,
      session_id: query.sessionId,
    } as SdkMessage)
    query.emit(assistant(query, 'msg_wake', [{ type: 'text', text: 'The build finished.' }]))
  }

  const turns = (): MapperEffect[] => target.effects.filter((effect) => effect.kind === 'agentTurn')

  it('reports a turn Claude Code starts between turns, as when a background command ends', async () => {
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'Build it' }])
    const query = s.sdk.last
    wake(query)
    await settle()
    expect(turns()).toEqual([{ kind: 'agentTurn', phase: 'started' }])
    expect(target.entries().at(-1)).toMatchObject({
      kind: 'agent',
      markdown: 'The build finished.',
    })
    query.finish()
    await settle()
    expect(turns()).toEqual([
      { kind: 'agentTurn', phase: 'started' },
      {
        kind: 'agentTurn',
        phase: 'ended',
        result: expect.objectContaining({
          stopReason: 'end_turn',
          tokens: expect.objectContaining({ input: 10, output: 5 }),
        }),
      },
    ])
  })

  it('stops a turn Claude Code started on its own', async () => {
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'Build it' }])
    const query = s.sdk.last
    s.sdk.onInterrupt = (q) => q.finish({ terminal_reason: 'aborted_streaming' })
    wake(query)
    await settle()
    await s.connection.cancel(sessionId)
    await settle()
    expect(query.calls.map((call) => call.method)).toContain('interrupt')
    expect(turns().at(-1)).toEqual({
      kind: 'agentTurn',
      phase: 'ended',
      result: expect.objectContaining({ stopReason: 'cancelled' }),
    })
  })

  it('lets a prompt sent during a turn Claude Code started join it', async () => {
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'Build it' }])
    const query = s.sdk.last
    wake(query)
    await settle()
    s.sdk.script = () => {}
    const joined = s.connection.prompt(sessionId, [{ type: 'text', text: 'And test it' }])
    await settle()
    expect(query.inputs.at(-1)!.message.content).toEqual([{ type: 'text', text: 'And test it' }])
    query.finish()
    await expect(joined).resolves.toMatchObject({ stopReason: 'end_turn' })
    // The prompt's turn ends it, so the host hears no end of the agent's own.
    expect(turns()).toEqual([
      { kind: 'agentTurn', phase: 'started' },
      { kind: 'agentTurn', phase: 'joined' },
    ])
  })

  it('ends a turn at its result while a background subagent it started runs on', async () => {
    const task = 'a9f0c2'
    const system = (query: FakeQuery, fields: Record<string, unknown>) =>
      ({ type: 'system', session_id: query.sessionId, ...fields }) as SdkMessage
    const result = (query: FakeQuery) =>
      ({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '',
        stop_reason: 'end_turn',
        terminal_reason: 'completed',
        total_cost_usd: 0,
        usage: { input_tokens: 10, output_tokens: 5 },
        modelUsage: {},
        session_id: query.sessionId,
      }) as SdkMessage
    // Claude Code holds its idle state back until the subagent ends.
    s.sdk.script = (q) => {
      q.running()
      q.emit(
        system(q, { subtype: 'init' }),
        system(q, {
          subtype: 'task_started',
          task_id: task,
          tool_use_id: 'toolu_bg',
          description: 'Draw mockups',
          subagent_type: 'general-purpose',
          is_backgrounded: true,
          task_type: 'local_agent',
        }),
        assistant(q, 'msg_1', [{ type: 'text', text: 'While we wait, read the diagram.' }]),
        result(q),
      )
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Draw them' }]),
    ).resolves.toMatchObject({ stopReason: 'end_turn' })
    // Once it ends, Claude Code reports back in a turn of its own, without a running state.
    const query = s.sdk.last
    query.emit(
      system(query, { subtype: 'task_notification', task_id: task, status: 'completed' }),
      system(query, { subtype: 'init' }),
      assistant(query, 'msg_2', [{ type: 'text', text: 'The mockups are ready.' }]),
    )
    await settle()
    expect(turns()).toEqual([{ kind: 'agentTurn', phase: 'started' }])
    query.finish()
    await settle()
    expect(turns().at(-1)).toMatchObject({ kind: 'agentTurn', phase: 'ended' })
    expect(target.entries().at(-1)).toMatchObject({ markdown: 'The mockups are ready.' })
  })

  it('fails a turn Claude Code started on its own when its query ends', async () => {
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'Build it' }])
    const query = s.sdk.last
    wake(query)
    await settle()
    query.close()
    await settle()
    expect(turns().at(-1)).toMatchObject({ kind: 'agentTurn', phase: 'failed' })
  })

  it('settles a result arriving while already idle without waiting for another idle state', async () => {
    // Turn 1 establishes session.states = true and leaves session.busy = false.
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'First' }])
    // Turn 2 emits a result directly without a running -> idle transition (e.g. fast failure or
    // synthetic response). It must settle instead of hanging forever waiting for idle.
    s.sdk.script = (query) => {
      query.emit({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['Rate limit reached'],
        stop_reason: null,
        total_cost_usd: 0,
        usage: {},
        modelUsage: {},
        session_id: query.sessionId,
      } as SdkMessage)
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Second' }]),
    ).rejects.toMatchObject({ kind: 'agent_error', message: 'Rate limit reached' })
    // Even if idle precedes result without running, the result still settles cleanly.
    s.sdk.script = (query) => {
      query.emit(
        {
          type: 'system',
          subtype: 'session_state_changed',
          state: 'idle',
          session_id: query.sessionId,
        } as SdkMessage,
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: '',
          stop_reason: 'end_turn',
          total_cost_usd: 0,
          usage: { input_tokens: 5, output_tokens: 2 },
          modelUsage: {},
          session_id: query.sessionId,
        } as SdkMessage,
      )
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Third' }]),
    ).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('settles a turn at its result when a non-shell background task holds idle back', async () => {
    const system = (query: FakeQuery, fields: Record<string, unknown>) =>
      ({ type: 'system', session_id: query.sessionId, ...fields }) as SdkMessage
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        system(query, {
          subtype: 'task_started',
          task_id: 'mon-1',
          description: 'Watch deployment logs',
          task_type: 'monitor_mcp',
        }),
        assistant(query, 'msg_mon', [{ type: 'text', text: 'Monitoring in the background.' }]),
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: '',
          stop_reason: 'end_turn',
          terminal_reason: 'completed',
          total_cost_usd: 0,
          usage: { input_tokens: 10, output_tokens: 5 },
          modelUsage: {},
          session_id: query.sessionId,
        } as SdkMessage,
      )
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Watch logs' }]),
    ).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('settles a turn with a background shell or Monitor task, holds wakeup handoff, and resumes agentTurn without running state', async () => {
    const system = (query: FakeQuery, fields: Record<string, unknown>) =>
      ({ type: 'system', session_id: query.sessionId, ...fields }) as SdkMessage
    const resultMsg = (query: FakeQuery) =>
      ({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '',
        stop_reason: 'end_turn',
        terminal_reason: 'completed',
        total_cost_usd: 0,
        usage: { input_tokens: 10, output_tokens: 5 },
        modelUsage: {},
        session_id: query.sessionId,
      }) as SdkMessage
    const bgRuns = () =>
      target.effects.flatMap((effect) =>
        effect.kind === 'backgroundRunning' ? [effect.running] : [],
      )

    // 第一轮启动内置 Monitor（线上 task_type 为 local_bash），在 result 处结算，随后 CLI 进入 idle。
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        system(query, { subtype: 'init' }),
        assistant(query, 'msg_m1', [
          {
            type: 'tool_use',
            id: 'toolu_mon',
            name: 'Monitor',
            input: { command: 'npm run build', description: 'Watch build', timeout_ms: 60_000 },
          },
        ]),
        system(query, {
          subtype: 'task_started',
          task_id: 'b-mon',
          tool_use_id: 'toolu_mon',
          description: 'Watch build',
          task_type: 'local_bash',
          is_backgrounded: true,
        }),
        system(query, {
          subtype: 'background_tasks_changed',
          tasks: [{ task_id: 'b-mon', task_type: 'local_bash', description: 'Watch build' }],
        }),
        assistant(query, 'msg_m2', [{ type: 'text', text: 'Waiting for build monitor.' }]),
        resultMsg(query),
        system(query, { subtype: 'session_state_changed', state: 'idle' }),
      )
    }

    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Run and watch build' }]),
    ).resolves.toMatchObject({ stopReason: 'end_turn' })
    const query = s.sdk.last
    const taskLists = () =>
      target.effects.flatMap((effect) => (effect.kind === 'tasks' ? [effect.tasks] : []))
    expect(taskLists().at(-1)).toMatchObject([
      { id: 'b-mon', kind: 'monitor', command: 'npm run build', status: 'running' },
    ])
    expect(bgRuns().at(-1)).toBe(true)

    // 后台 Monitor 完成后先发 task_updated / task_notification / background_tasks_changed([])；
    // 交接保护窗口内暂缓释放 backgroundRunning: false，避免提前判定空闲。
    query.emit(
      system(query, {
        subtype: 'task_updated',
        task_id: 'b-mon',
        patch: { status: 'completed' },
      }),
      system(query, {
        subtype: 'task_notification',
        task_id: 'b-mon',
        tool_use_id: 'toolu_mon',
        status: 'completed',
        summary: 'Build finished',
        output_file: '',
      }),
      system(query, { subtype: 'background_tasks_changed', tasks: [] }),
    )
    await settle()
    expect(bgRuns().at(-1)).toBe(true)

    // 即使 CLI 未发送 session_state_changed: running 且 session.busy 为 false，
    // 收到顶层 <task-notification> 用户消息 + assistant + result 仍应自动唤醒并收口 agentTurn。
    query.emit(
      {
        type: 'user',
        message: { role: 'user', content: '<task-notification>Build finished</task-notification>' },
        parent_tool_use_id: null,
        origin: { kind: 'task-notification' },
        isReplay: true,
        session_id: query.sessionId,
      } as SdkMessage,
      assistant(query, 'msg_m3', [{ type: 'text', text: 'Build succeeded, deploying now.' }]),
      resultMsg(query),
    )
    await settle()
    expect(turns()).toEqual([
      { kind: 'agentTurn', phase: 'started' },
      {
        kind: 'agentTurn',
        phase: 'ended',
        result: expect.objectContaining({ stopReason: 'end_turn' }),
      },
    ])
    // agentTurn 启动后立即释放交接保护，确保最终 backgroundRunning 回落为 false。
    expect(bgRuns().at(-1)).toBe(false)
    expect(target.entries().at(-1)).toMatchObject({
      kind: 'agent',
      markdown: 'Build succeeded, deploying now.',
    })
  })

  it('releases deferred backgroundRunning after handoff timeout if no wakeup arrives, and immediately on explicit stopTask', async () => {
    const custom = await setup({}, {}, {}, { wakeupHandoffMs: 30 })
    const customTarget = new Target()
    const { sessionId: sid } = await custom.connection.newSession('/repo')
    custom.connection.register(sid, customTarget)
    const system = (query: FakeQuery, fields: Record<string, unknown>) =>
      ({ type: 'system', session_id: query.sessionId, ...fields }) as SdkMessage
    const bgRuns = () =>
      customTarget.effects.flatMap((effect) =>
        effect.kind === 'backgroundRunning' ? [effect.running] : [],
      )

    try {
      custom.sdk.script = (query) => {
        query.running()
        query.emit(
          system(query, {
            subtype: 'task_started',
            task_id: 'sh-timeout',
            description: 'Build',
            task_type: 'local_bash',
            is_backgrounded: true,
          }),
          system(query, {
            subtype: 'background_tasks_changed',
            tasks: [{ task_id: 'sh-timeout', task_type: 'local_bash', description: 'Build' }],
          }),
        )
        query.finish()
      }
      await custom.connection.prompt(sid, [{ type: 'text', text: 'Start build' }])
      const query = custom.sdk.last
      expect(bgRuns().at(-1)).toBe(true)

      // 任务自然结束后若上游确实未唤醒，超过交接保护窗口自动回落为 false。
      query.emit(
        system(query, {
          subtype: 'task_notification',
          task_id: 'sh-timeout',
          status: 'completed',
          summary: 'done',
          output_file: '',
        }),
        system(query, { subtype: 'background_tasks_changed', tasks: [] }),
      )
      await settle()
      expect(bgRuns().at(-1)).toBe(true)
      await vi.waitFor(() => expect(bgRuns().at(-1)).toBe(false), { timeout: 10_000 })

      // 再启动一个后台命令并由用户显式 stopTask：收到停止通知后应立即释放，不等待超时窗口。
      custom.sdk.script = (q) => {
        q.running()
        q.emit(
          system(q, {
            subtype: 'task_started',
            task_id: 'sh-stop',
            description: 'Long server',
            task_type: 'local_bash',
            is_backgrounded: true,
          }),
          system(q, {
            subtype: 'background_tasks_changed',
            tasks: [{ task_id: 'sh-stop', task_type: 'local_bash', description: 'Long server' }],
          }),
        )
        q.finish()
      }
      await custom.connection.prompt(sid, [{ type: 'text', text: 'Start server' }])
      expect(bgRuns().at(-1)).toBe(true)
      await custom.connection.stopTask!(sid, 'sh-stop')
      query.emit(
        system(query, {
          subtype: 'task_notification',
          task_id: 'sh-stop',
          status: 'stopped',
          summary: 'stopped',
          output_file: '',
        }),
        system(query, { subtype: 'background_tasks_changed', tasks: [] }),
      )
      await settle()
      expect(bgRuns().at(-1)).toBe(false)
    } finally {
      custom.connection.close()
    }
  })

  it('rejects a second concurrent prompt without pushing input or invoking sent', async () => {
    s.sdk.script = (query) => query.running()
    const first = s.connection.prompt(sessionId, [{ type: 'text', text: 'First' }])
    await settle()
    const query = s.sdk.last
    expect(query.inputs).toHaveLength(1)
    const sent = vi.fn()
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Second while running' }], sent),
    ).rejects.toMatchObject({ kind: 'agent_error' })
    expect(query.inputs).toHaveLength(1)
    expect(sent).not.toHaveBeenCalled()
    query.finish()
    await expect(first).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('tags missing-session errors returned in a result frame with RESOURCE_NOT_FOUND and marks stale', async () => {
    s.sdk.script = (query) => {
      query.running()
      query.finish({
        subtype: 'error_during_execution',
        is_error: true,
        errors: [`No conversation found with session ID: ${query.sessionId}`],
      })
    }
    const queriesBefore = s.sdk.queries.length
    const error = await s.connection
      .prompt(sessionId, [{ type: 'text', text: 'Hi' }])
      .catch((e: unknown) => e)
    expect(error).toMatchObject({ kind: 'agent_error', code: -32002 })
    // Because the session was marked stale, the next prompt reopens a fresh query.
    s.sdk.script = new FakeClaudeSdk().script
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Retry' }]),
    ).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(s.sdk.queries.length).toBeGreaterThan(queriesBefore)
  })

  it('preserves a result API error when the query exits early before going idle, and lets Retry reopen cleanly', async () => {
    const apiError =
      'Agent terminated early due to an API error: Service temporarily unavailable (HTTP 503, api_error)'
    s.sdk.script = (query) => {
      query.running()
      query.emit({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: [apiError],
        stop_reason: null,
        total_cost_usd: 0,
        usage: {},
        modelUsage: {},
        session_id: query.sessionId,
      } as SdkMessage)
      query.close()
    }
    const queriesBefore = s.sdk.queries.length
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Run check' }]),
    ).rejects.toMatchObject({ kind: 'agent_error', message: apiError })

    // A retry reopens a fresh query and runs the turn cleanly.
    s.sdk.script = new FakeClaudeSdk().script
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Run check' }]),
    ).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(s.sdk.queries.length).toBeGreaterThan(queriesBefore)
  })

  it('preserves synthetic assistant errors when the query exits before sending a result frame', async () => {
    s.sdk.script = (query) => {
      query.running()
      query.emit({
        type: 'assistant',
        uuid: 'u-err',
        session_id: query.sessionId,
        parent_tool_use_id: null,
        error: 'authentication_failed',
        message: {
          id: 'msg-err',
          model: '<synthetic>',
          content: [{ type: 'text', text: 'Not logged in. Please run /login' }],
        },
      } as SdkMessage)
      query.close()
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Hello' }]),
    ).rejects.toMatchObject({
      kind: 'auth_required',
      message: 'Not logged in. Please run /login',
    })
  })

  it('asks for the events of every hook only from a CLI known to take the option (#13980)', async () => {
    let cli = '/opt/claude/bin/claude'
    const { sdk, connection } = await setup({}, {}, { currentCli: async () => cli })
    const asks = async (claude_code_version: string, options = {}) => {
      sdk.init = { ...sdk.init, claude_code_version }
      await connection.newSession('/repo', options)
      return sdk.last.options.includeHookEvents
    }
    expect(await asks('2.1.89', { hidden: 'side' })).toBe(false)
    const olderCliMeanwhile = async () => {
      cli = '/older/claude'
      expect(await asks('2.1.88')).toBe(false)
      sdk.init = { ...sdk.init, claude_code_version: '2.1.89' }
      return '/repo'
    }
    expect(await asks('2.1.89', { resolveClaudeCwd: olderCliMeanwhile })).toBe(true)
    sdk.last.emit({ type: 'system', subtype: 'init' } as SdkMessage)
    expect(await asks('2.1.88')).toBe(false)
  })
})

describe('terminal-only commands', () => {
  const names = (target: Target): string[] =>
    target.thread.session.commands.map((command) => command.name)
  const init = (query: FakeQuery, terminal: string[]): SdkMessage =>
    ({
      type: 'system',
      subtype: 'init',
      session_id: query.sessionId,
      terminal_slash_commands: terminal,
    }) as SdkMessage

  async function opened(s: Awaited<ReturnType<typeof setup>>, version: string) {
    s.sdk.init = { ...s.sdk.init, claude_code_version: version }
    const target = new Target()
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, target)
    await settle()
    return { target, sessionId }
  }

  it('leaves out, before a turn of its own, what a turn of the same version named', async () => {
    const kettuDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-claude-dir-'))
    dirs.push(kettuDir)
    const s = await setup({}, {}, { kettuDir })
    const first = await opened(s, '2.1.327')
    // Claude Code names them only in the init a turn starts with.
    expect(names(first.target)).toEqual(['review', 'statusline'])
    s.sdk.script = (query) => {
      query.running()
      query.emit(init(query, ['statusline']))
      query.finish()
    }
    await s.connection.prompt(first.sessionId, [{ type: 'text', text: 'Hi' }])
    expect(names(first.target)).toEqual(['review'])

    const second = await opened(s, '2.1.327')
    expect(names(second.target)).toEqual(['review'])

    s.connection.close()
    await vi.waitFor(async () =>
      expect(await readFile(path.join(kettuDir, 'terminal-commands.json'), 'utf8')).toContain(
        'statusline',
      ),
    )
    const later = await setup({}, {}, { kettuDir })
    expect(names((await opened(later, '2.1.327')).target)).toEqual(['review'])
    // Another version may name others, so its sessions wait for a turn of their own.
    expect(names((await opened(later, '2.1.328')).target)).toEqual(['review', 'statusline'])
  })
})

describe('ultracode', () => {
  const option = (config: readonly ConfigOption[]): ConfigOption | undefined =>
    config.find((item) => item.id === '__ultracode')
  const flags = (query: FakeQuery): unknown[] =>
    query.calls.filter((call) => call.method === 'applyFlagSettings').map((call) => call.args[0])

  it('is offered whatever the model lists for effort', async () => {
    const s = await setup()
    s.sdk.init = {
      commands: [],
      models: [{ value: 'default', displayName: 'Default', description: '' }],
    }
    const { config } = await s.connection.newSession('/repo')
    expect(config.some((item) => item.id === 'effort')).toBe(false)
    expect(option(config)).toMatchObject({
      id: '__ultracode',
      name: 'Ultracode',
      category: 'other',
      type: 'boolean',
      value: 'default',
      defaultValue: false,
      indicator: true,
      idleOnly: true,
    })
  })

  it('is offered when the model effort levels leave out xhigh and max', async () => {
    const s = await setup()
    const { config } = await s.connection.newSession('/repo')
    expect(config.find((item) => item.id === 'effort')?.choices?.map((c) => c.value)).toEqual([
      'low',
      'medium',
      'high',
    ])
    expect(option(config)).toMatchObject({ value: 'default' })
  })

  it('inherits the value the settings resolve, and sends no startup flag', async () => {
    const s = await setup()
    s.sdk.settings = { ultracode: true }
    const { config } = await s.connection.newSession('/repo')
    expect(option(config)).toMatchObject({ value: 'default', defaultValue: true })
    expect(s.sdk.last.flagSettings?.ultracode).toBeUndefined()
    expect(s.sdk.calls.find((call) => call.method === 'resolveSettings')?.args[0]).toEqual({
      cwd: '/repo',
      settingSources: ['user', 'project', 'local'],
    })
  })

  it('takes a setting the agent leaves unset as off', async () => {
    const s = await setup()
    s.sdk.settings = { effortLevel: 'high' }
    const { config } = await s.connection.newSession('/repo')
    expect(option(config)).toMatchObject({ value: 'default', defaultValue: false })
  })

  it('reads the inherited value in the configuration folder it opens the query in', async () => {
    const s = await setup({ CLAUDE_CONFIG_DIR: '/home/ada/.claude-work' })
    s.sdk.settings = { ultracode: true }
    const { config } = await s.connection.newSession('/repo')
    expect(option(config)?.defaultValue).toBe(true)
    expect(s.sdk.calls.find((call) => call.method === 'resolveSettings')?.args[1]).toBe(
      '/home/ada/.claude-work',
    )
  })

  it('sets default, on and off through the standard flag settings', async () => {
    const s = await setup()
    s.sdk.settings = { ultracode: true }
    const { sessionId, config: initial } = await s.connection.newSession('/repo')
    expect(option(initial)?.value).toBe('default')
    let config = await s.connection.setConfigOption(sessionId, '__ultracode', true)
    expect(option(config)?.value).toBe(true)
    config = await s.connection.setConfigOption(sessionId, '__ultracode', false)
    expect(option(config)?.value).toBe(false)
    config = await s.connection.setConfigOption(sessionId, '__ultracode', 'default')
    expect(option(config)).toMatchObject({ value: 'default', defaultValue: true })
    expect(flags(s.sdk.last)).toEqual([
      { ultracode: true },
      { ultracode: false },
      { ultracode: true },
    ])
  })

  it('resets to default by sending the resolved value', async () => {
    const s = await setup()
    s.sdk.settings = { ultracode: true }
    const { sessionId } = await s.connection.newSession('/repo')
    await s.connection.setConfigOption(sessionId, '__ultracode', false)
    await s.connection.setConfigOption(sessionId, '__ultracode', 'default')
    expect(flags(s.sdk.last).at(-1)).toEqual({ ultracode: true })
  })

  it('resends the inherited true value when the effort changes', async () => {
    const s = await setup()
    s.sdk.settings = { ultracode: true }
    const { sessionId } = await s.connection.newSession('/repo')
    await s.connection.setConfigOption(sessionId, 'effort', 'low')
    expect(flags(s.sdk.last)).toEqual([{ effortLevel: 'low', ultracode: true }])
  })

  it('keeps an explicit off when the effort changes', async () => {
    const s = await setup()
    s.sdk.settings = { ultracode: true }
    const { sessionId } = await s.connection.newSession('/repo')
    await s.connection.setConfigOption(sessionId, '__ultracode', false)
    await s.connection.setConfigOption(sessionId, 'effort', 'low')
    expect(flags(s.sdk.last)).toEqual([
      { ultracode: false },
      { effortLevel: 'low', ultracode: false },
    ])
  })

  it('refuses a change that needs an inherited value it cannot resolve', async () => {
    const s = await setup()
    s.sdk.settingsError = new Error('unreadable settings')
    const { sessionId, config } = await s.connection.newSession('/repo')
    expect(option(config)?.defaultValue).toBeNull()
    await expect(
      s.connection.setConfigOption(sessionId, '__ultracode', 'default'),
    ).rejects.toBeInstanceOf(AgentRequestError)
    await expect(s.connection.setConfigOption(sessionId, 'effort', 'low')).rejects.toBeInstanceOf(
      AgentRequestError,
    )
    expect(flags(s.sdk.last)).toEqual([])
  })

  it('leaves the choice alone when the SDK refuses the setting', async () => {
    const s = await setup()
    const { sessionId } = await s.connection.newSession('/repo')
    s.sdk.flagError = new Error('refused')
    await expect(s.connection.setConfigOption(sessionId, '__ultracode', true)).rejects.toThrow(
      'refused',
    )
    s.sdk.flagError = null
    const { config } = await s.connection.resumeSession(sessionId, '/repo')
    expect(option(config)?.value).toBe('default')
  })

  it('reapplies an explicit value when the query reopens', async () => {
    const s = await setup()
    const { sessionId } = await s.connection.newSession('/repo')
    await s.connection.setConfigOption(sessionId, '__ultracode', true)
    s.sdk.script = (query) => {
      query.running()
      query.close()
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }]),
    ).rejects.toBeInstanceOf(AgentRequestError)
    s.sdk.script = new FakeClaudeSdk().script
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    const reopened = s.sdk.last
    expect(flags(reopened)).toEqual([{ ultracode: true }])
    const { config } = await s.connection.resumeSession(sessionId, '/repo')
    expect(option(config)?.value).toBe(true)
  })

  it('inherits the new default when a default choice reopens', async () => {
    const s = await setup()
    s.sdk.settings = { ultracode: false }
    const { sessionId } = await s.connection.newSession('/repo')
    s.sdk.script = (query) => {
      query.running()
      query.close()
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }]),
    ).rejects.toBeInstanceOf(AgentRequestError)
    s.sdk.script = new FakeClaudeSdk().script
    s.sdk.settings = { ultracode: true }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    const reopened = s.sdk.last
    expect(flags(reopened)).toEqual([])
    const { config } = await s.connection.resumeSession(sessionId, '/repo')
    expect(option(config)).toMatchObject({ value: 'default', defaultValue: true })
  })
})

describe('effort at its default', () => {
  const ALL_LEVELS: ('low' | 'medium' | 'high' | 'xhigh' | 'max')[] = [
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ]
  const effort = (config: readonly ConfigOption[]) => config.find((item) => item.id === 'effort')
  const withModel = (resolvedModel: string, levels = ALL_LEVELS) => ({
    commands: [],
    models: [
      {
        value: 'default',
        resolvedModel,
        displayName: 'Default (recommended)',
        description: '',
        supportsEffort: true,
        supportedEffortLevels: levels,
      },
    ],
  })

  it("shows the model's documented default as its value, with no Default choice", async () => {
    const s = await setup()
    s.sdk.init = withModel('claude-opus-5-5[1m]')
    const { config } = await s.connection.newSession('/repo')
    expect(effort(config)?.value).toBe('medium')
    expect(effort(config)?.choices?.map((c) => c.value)).toEqual(ALL_LEVELS)
  })

  it('shows high for a model whose default the docs leave to the general rule', async () => {
    const s = await setup()
    s.sdk.init = withModel('claude-fable-5-1')
    const { config } = await s.connection.newSession('/repo')
    expect(effort(config)?.value).toBe('high')
  })

  it('runs a default above what the model offers at its highest level below it', async () => {
    const s = await setup()
    s.sdk.init = withModel('claude-opus-4-7', ['low', 'medium', 'high'])
    const { config } = await s.connection.newSession('/repo')
    expect(effort(config)?.value).toBe('high')
  })

  it('takes the level saved for the model, then the environment over it', async () => {
    const s = await setup()
    s.sdk.init = withModel('claude-opus-5-5')
    s.sdk.settings = { modelSettings: { 'claude-opus-5-5-20261001': { effortLevel: 'low' } } }
    expect(effort((await s.connection.newSession('/repo')).config)?.value).toBe('low')
    const env = await setup({ CLAUDE_CODE_EFFORT_LEVEL: 'xhigh' })
    env.sdk.init = s.sdk.init
    env.sdk.settings = s.sdk.settings
    expect(effort((await env.connection.newSession('/repo')).config)?.value).toBe('xhigh')
  })

  it('starts at the level the environment names, which holds back no later pick', async () => {
    const byEnv = await setup({ CLAUDE_CODE_EFFORT_LEVEL: 'max' })
    const bySettings = await setup()
    bySettings.sdk.settings = { env: { CLAUDE_CODE_EFFORT_LEVEL: 'max', KEPT: '1' } }
    for (const { sdk, connection } of [byEnv, bySettings]) {
      sdk.init = withModel('claude-opus-5-5')
      expect(effort((await connection.newSession('/repo')).config)?.value).toBe('max')
      expect(sdk.last.options.effort).toBe('max')
      expect(sdk.last.flagSettings).toMatchObject({ env: { CLAUDE_CODE_EFFORT_LEVEL: '' } })
    }
  })

  it('sends no level while the session keeps its default', async () => {
    const s = await setup()
    s.sdk.init = withModel('claude-opus-5-5')
    const { sessionId } = await s.connection.newSession('/repo')
    s.sdk.script = (query) => {
      query.running()
      query.close()
    }
    await expect(
      s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }]),
    ).rejects.toBeInstanceOf(AgentRequestError)
    s.sdk.script = new FakeClaudeSdk().script
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    expect(s.sdk.last.calls.some((call) => call.method === 'applyFlagSettings')).toBe(false)
  })

  it('derives effort levels for aliases and full ids when CLI omits supportsEffort metadata, and exposes them to list_agents', async () => {
    const s = await setup()
    s.sdk.init = {
      commands: [],
      models: [
        {
          value: 'default',
          resolvedModel: 'claude-opus-5-5',
          displayName: 'Default (recommended)',
          description: 'Opus 5.5 · Best for everyday, complex tasks',
        },
        {
          value: 'opus',
          resolvedModel: 'claude-opus-5-5',
          displayName: 'Opus 5.5',
          description: 'For complex work',
        },
        {
          value: 'sonnet',
          resolvedModel: 'claude-sonnet-5-5',
          displayName: 'Sonnet 5.5',
          description: 'For everyday tasks',
        },
        {
          value: 'haiku',
          resolvedModel: 'claude-haiku-5-5',
          displayName: 'Haiku 5.5',
          description: 'Fastest',
        },
        {
          value: 'claude-sonnet-4-6',
          displayName: 'Sonnet 4.6',
          description: 'Previous Sonnet',
        },
        {
          value: 'claude-haiku-4-5',
          displayName: 'Haiku 4.5',
          description: 'Legacy Haiku',
        },
      ],
    }

    const opened = await s.connection.newSession('/repo')
    expect(effort(opened.config)).toMatchObject({
      id: 'effort',
      value: 'medium',
      choices: ALL_LEVELS.map((value) => ({ value, name: expect.any(String) })),
    })
    expect(opened.modelLevels?.opus?.choices?.map((c) => c.value)).toEqual(ALL_LEVELS)
    expect(opened.modelLevels?.sonnet?.choices?.map((c) => c.value)).toEqual(ALL_LEVELS)
    expect(opened.modelLevels?.haiku?.choices?.map((c) => c.value)).toEqual(ALL_LEVELS)
    expect(opened.modelLevels?.['claude-sonnet-4-6']?.choices?.map((c) => c.value)).toEqual([
      'low',
      'medium',
      'high',
      'max',
    ])
    expect(opened.modelLevels?.['claude-haiku-4-5']).toBeNull()

    // Selecting an effort level forwards effortLevel to Claude Code CLI.
    let config = await s.connection.setConfigOption(opened.sessionId, 'effort', 'xhigh')
    expect(effort(config)?.value).toBe('xhigh')
    expect(
      s.sdk.last.calls.filter((call) => call.method === 'applyFlagSettings').map((c) => c.args[0]),
    ).toEqual([{ effortLevel: 'xhigh', ultracode: false }])

    // Switching to Sonnet 4.6 carries xhigh down to high instead of dropping effort.
    config = await s.connection.setConfigOption(opened.sessionId, 'model', 'claude-sonnet-4-6')
    expect(effort(config)?.value).toBe('high')
    expect(effort(config)?.choices?.map((c) => c.value)).toEqual(['low', 'medium', 'high', 'max'])

    // Switching to Haiku 5.5 exposes full effort levels; switching to Haiku 4.5 hides effort.
    config = await s.connection.setConfigOption(opened.sessionId, 'model', 'haiku')
    expect(effort(config)?.choices?.map((c) => c.value)).toEqual(ALL_LEVELS)
    config = await s.connection.setConfigOption(opened.sessionId, 'model', 'claude-haiku-4-5')
    expect(effort(config)).toBeUndefined()

    // Populating AgentOptionsStore clears stale noLevels and feeds list_agents (`offered`) and `pickedValues`.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-claude-options-'))
    dirs.push(dir)
    const store = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
    })
    store.started(
      'claude-code',
      opened.config.filter((o) => o.id !== 'effort'),
      '/repo',
    )
    expect(store.get('claude-code')?.noLevels).toEqual(['default'])
    store.started('claude-code', opened.config, '/repo', opened.modelLevels)
    const entry = store.get('claude-code')
    expect(entry?.noLevels).toEqual(['claude-haiku-4-5'])
    expect(offered(entry).models).toEqual([
      { id: 'default', name: 'Default (recommended)', efforts: ALL_LEVELS },
      { id: 'opus', name: 'Opus 5.5', efforts: ALL_LEVELS },
      { id: 'sonnet', name: 'Sonnet 5.5', efforts: ALL_LEVELS },
      { id: 'haiku', name: 'Haiku 5.5', efforts: ALL_LEVELS },
      { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', efforts: ['low', 'medium', 'high', 'max'] },
      { id: 'claude-haiku-4-5', name: 'Haiku 4.5', efforts: [] },
    ])
    expect(
      pickedValues(
        entry,
        {},
        { model: 'sonnet', effort: 'high' },
        { id: 'claude-code', name: 'Claude Code' },
      ),
    ).toEqual({ values: { model: 'sonnet', effort: 'high' } })
    expect(
      pickedValues(
        entry,
        {},
        { model: 'claude-haiku-4-5', effort: 'high' },
        { id: 'claude-code', name: 'Claude Code' },
      ),
    ).toEqual({
      error: "Claude Code's model claude-haiku-4-5 offers no choice of effort. Leave effort out.",
    })
  })

  it('normalizes model alias fable to listed full model id claude-fable-5-2 on first setConfigOption', async () => {
    const s = await setup()
    s.sdk.init = {
      commands: [],
      models: [
        {
          value: 'default',
          resolvedModel: 'claude-haiku-5-5',
          displayName: 'Default (recommended)',
          description: 'Haiku 5.5',
          supportsEffort: true,
          supportedEffortLevels: ALL_LEVELS,
        },
        {
          value: 'haiku',
          resolvedModel: 'claude-haiku-5-5',
          displayName: 'Haiku 5.5',
          description: 'Fastest',
          supportsEffort: true,
          supportedEffortLevels: ALL_LEVELS,
        },
        {
          value: 'claude-fable-5-2',
          displayName: 'Fable 5.2',
          description: 'Strongest',
          supportsEffort: true,
          supportedEffortLevels: ALL_LEVELS,
        },
      ],
    }
    const opened = await s.connection.newSession('/repo')
    const config = await s.connection.setConfigOption(opened.sessionId, 'model', 'fable')
    const modelOpt = config.find((o) => o.id === 'model')
    expect(modelOpt?.value).toBe('claude-fable-5-2')
    expect(modelOpt?.choices?.find((c) => c.value === 'claude-fable-5-2')?.name).toBe('Fable 5.2')
    expect(modelOpt?.choices?.some((c) => c.value === 'fable')).toBe(false)
    expect(s.sdk.last.calls.find((call) => call.method === 'setModel')?.args).toEqual([
      'claude-fable-5-2',
    ])
  })

  it('honors explicit SDK supportedEffortLevels and supportsEffort: false over fallback', async () => {
    const s = await setup()
    s.sdk.init = {
      commands: [],
      models: [
        {
          value: 'default',
          resolvedModel: 'claude-opus-5-5',
          displayName: 'Default (recommended)',
          description: 'Opus 5.5',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium'],
        },
        {
          value: 'opus',
          resolvedModel: 'claude-opus-5-5',
          displayName: 'Opus 5.5',
          description: '',
          supportsEffort: false,
        },
      ],
    }
    const opened = await s.connection.newSession('/repo')
    expect(effort(opened.config)?.choices?.map((c) => c.value)).toEqual(['low', 'medium'])
    expect(opened.modelLevels?.default?.choices?.map((c) => c.value)).toEqual(['low', 'medium'])
    expect(opened.modelLevels?.opus).toBeNull()
    const switched = await s.connection.setConfigOption(opened.sessionId, 'model', 'opus')
    expect(effort(switched)).toBeUndefined()
  })

  it('clears effortLevel via applyFlagSettings when switching to a model without compatible effort (#7769)', async () => {
    const s = await setup()
    s.sdk.settings = { ultracode: true }
    s.sdk.init = {
      commands: [],
      models: [
        {
          value: 'default',
          resolvedModel: 'claude-opus-5-5',
          displayName: 'Default (recommended)',
          description: 'Opus 5.5',
          supportsEffort: true,
          supportedEffortLevels: ALL_LEVELS,
        },
        {
          value: 'opus',
          resolvedModel: 'claude-opus-5-5',
          displayName: 'Opus 5.5',
          description: 'Opus 5.5',
          supportsEffort: true,
          supportedEffortLevels: ALL_LEVELS,
        },
        {
          value: 'claude-sonnet-4-6',
          displayName: 'Sonnet 4.6',
          description: 'Sonnet 4.6',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'max'],
        },
        {
          value: 'claude-haiku-4-5',
          displayName: 'Haiku 4.5',
          description: 'Legacy Haiku',
          supportsEffort: false,
        },
        {
          value: 'claude-medium-only',
          displayName: 'Medium Only',
          description: 'Starts at medium effort',
          supportsEffort: true,
          supportedEffortLevels: ['medium', 'high'],
        },
      ],
    }
    const flags = () =>
      s.sdk.last.calls.filter((call) => call.method === 'applyFlagSettings').map((c) => c.args[0])

    const opened = await s.connection.newSession('/repo')
    expect(effort(opened.config)?.value).toBe('medium')

    // Explicit effort on Opus 5.5 -> carry down to high on Sonnet 4.6.
    let config = await s.connection.setConfigOption(opened.sessionId, 'effort', 'xhigh')
    expect(effort(config)?.value).toBe('xhigh')
    config = await s.connection.setConfigOption(opened.sessionId, 'model', 'claude-sonnet-4-6')
    expect(effort(config)?.value).toBe('high')

    // Switching to a non-effort model clears effortLevel in the CLI while preserving ultracode.
    config = await s.connection.setConfigOption(opened.sessionId, 'model', 'claude-haiku-4-5')
    expect(effort(config)).toBeUndefined()
    expect(flags()).toEqual([
      { effortLevel: 'xhigh', ultracode: true },
      { effortLevel: 'high', ultracode: true },
      { effortLevel: null, ultracode: true },
    ])

    // Switching back to Opus 5.5 uses its default (medium) with no extra flag update.
    config = await s.connection.setConfigOption(opened.sessionId, 'model', 'opus')
    expect(effort(config)?.value).toBe('medium')
    expect(flags()).toHaveLength(3)

    // Switching from low to a model with no level <= low also clears effortLevel to default.
    await s.connection.setConfigOption(opened.sessionId, 'effort', 'low')
    config = await s.connection.setConfigOption(opened.sessionId, 'model', 'claude-medium-only')
    expect(effort(config)?.value).toBe('high')
    expect(flags()).toEqual([
      { effortLevel: 'xhigh', ultracode: true },
      { effortLevel: 'high', ultracode: true },
      { effortLevel: null, ultracode: true },
      { effortLevel: 'low', ultracode: true },
      { effortLevel: null, ultracode: true },
    ])

    // Switching to a non-effort model while effort is already at default sends no redundant flags.
    config = await s.connection.setConfigOption(opened.sessionId, 'model', 'claude-haiku-4-5')
    expect(effort(config)).toBeUndefined()
    expect(flags()).toHaveLength(5)
  })

  it('keeps tracked effort when clearing effortLevel fails on model switch and retries on next switch (#7769)', async () => {
    const warnings: string[] = []
    const s = await setup(
      {},
      {},
      {
        hooks: {
          traffic: () => {},
          account: () => {},
          ignored: () => {},
          log: (level, message) => {
            if (level === 'warn') warnings.push(message)
          },
        },
      },
    )
    s.sdk.init = {
      commands: [],
      models: [
        {
          value: 'default',
          resolvedModel: 'claude-opus-5-5',
          displayName: 'Default (recommended)',
          description: 'Opus 5.5',
          supportsEffort: true,
          supportedEffortLevels: ALL_LEVELS,
        },
        {
          value: 'opus',
          resolvedModel: 'claude-opus-5-5',
          displayName: 'Opus 5.5',
          description: 'Opus 5.5',
          supportsEffort: true,
          supportedEffortLevels: ALL_LEVELS,
        },
        {
          value: 'claude-haiku-4-5',
          displayName: 'Haiku 4.5',
          description: 'Legacy Haiku',
          supportsEffort: false,
        },
      ],
    }
    const flags = () =>
      s.sdk.last.calls.filter((call) => call.method === 'applyFlagSettings').map((c) => c.args[0])

    const opened = await s.connection.newSession('/repo')
    await s.connection.setConfigOption(opened.sessionId, 'effort', 'high')

    s.sdk.flagError = new Error('flag rejected')
    let config = await s.connection.setConfigOption(opened.sessionId, 'model', 'claude-haiku-4-5')
    expect(effort(config)).toBeUndefined()
    expect(warnings).toContain('Could not clear effort high: flag rejected')

    // Because clearing failed, CLI still holds high; switching back to Opus reflects high accurately.
    s.sdk.flagError = null
    config = await s.connection.setConfigOption(opened.sessionId, 'model', 'opus')
    expect(effort(config)?.value).toBe('high')

    // Next switch to the non-effort model retries and clears effortLevel; returning to Opus shows default.
    config = await s.connection.setConfigOption(opened.sessionId, 'model', 'claude-haiku-4-5')
    expect(effort(config)).toBeUndefined()
    config = await s.connection.setConfigOption(opened.sessionId, 'model', 'opus')
    expect(effort(config)?.value).toBe('medium')
    expect(flags()).toEqual([
      { effortLevel: 'high', ultracode: false },
      { effortLevel: null, ultracode: false },
      { effortLevel: null, ultracode: false },
    ])
  })
})

describe('a plugin that checks a request', () => {
  const summary = {
    id: 'k1',
    agentId: 'claude-code',
    projectPath: '/repo',
    title: 'Fix it',
    status: 'running',
    origin: 'user',
    parentId: null,
    createdAt: 1,
    updatedAt: 2,
    archivedAt: null,
  } as SessionSummary

  /** A target that lets the plugins look at a request first, as the session manager does. */
  class Checked extends Target {
    constructor(private readonly hooks: PluginHooks) {
      super()
    }

    override async requestPermission(
      request: PermissionRequest,
      signal: AbortSignal,
    ): Promise<PermissionAnswer> {
      const entry = this.thread.byId[request.toolEntryId]
      this.apply(request.output)
      const tool = this.thread.byId[request.toolEntryId] ?? entry
      const verdict = await this.hooks.check(
        summary,
        requestFacts(tool?.kind === 'tool' ? tool : undefined),
      )
      const deny = request.options.find((option) => option.kind === 'reject_once')
      if (verdict && 'deny' in verdict && deny) return denialAnswer(deny, verdict.deny)
      return new Promise((resolve, reject) => {
        this.asked.push({ request, signal, answer: resolve })
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
  }

  let stop: (() => void) | null = null
  afterEach(() => stop?.())

  async function checked(script: string) {
    const s = await setup()
    const { client, host } = pluginClient({ functions: {} })
    stop = () => {
      client.stop()
      host.stop()
    }
    host.scripts.set('/check.js', script)
    client.register(
      { id: 'check', scriptPath: '/check.js', activation: ['session.permissionRequested'] },
      ['requests.check'],
    )
    const target = new Checked(
      new PluginHooks({
        client,
        refs: { content: () => Promise.reject(new Error('Not used')) },
        infos: { one: () => Promise.reject(new Error('Not used')) },
        title: () => 'Command guard',
        controls: () => PLUGIN_CONTROLS_DEFAULT,
        inOrder: (plugins) => [...plugins],
        log: () => {},
      }),
    )
    const sessionId = (await s.connection.newSession('/repo')).sessionId
    s.connection.register(sessionId, target)
    const ask = (command: string) =>
      s.sdk.last.options.canUseTool!(
        'Bash',
        { command },
        { signal: new AbortController().signal, toolUseID: `toolu_${command.length}` },
      )
    return { s, target, ask }
  }

  it('denies a command it refuses, and the agent is told the plugin and why', async () => {
    const { target, ask } = await checked(
      `kettu.on('session.permissionRequested', ({ request }) => request.command.includes('rm -rf') ? { deny: 'Not in this repo' } : undefined)`,
    )
    const result = await ask('rm -rf build')
    expect(result).toMatchObject({ behavior: 'deny' })
    expect(target.asked).toHaveLength(0)
    expect(target.entries().find((entry) => entry.kind === 'tool')).toMatchObject({
      toolKind: 'execute',
      title: 'rm -rf build',
    })
  })

  it('passes a command it has no word on to the user, which can still allow it', async () => {
    const { target, ask } = await checked(
      `kettu.on('session.permissionRequested', ({ request }) => request.command.includes('rm -rf') ? { deny: 'No' } : { allow: true })`,
    )
    const result = ask('npm test')
    await vi.waitFor(() => expect(target.asked).toHaveLength(1))
    target.asked[0]!.answer({ optionId: 'allow-once' })
    expect(await result).toMatchObject({ behavior: 'allow' })
  })
})

describe('permissions', () => {
  let s: Awaited<ReturnType<typeof setup>>
  let target: Target
  let sessionId: string

  beforeEach(async () => {
    s = await setup()
    target = new Target()
    sessionId = (await s.connection.newSession('/repo')).sessionId
    s.connection.register(sessionId, target)
  })

  function ask(signal = new AbortController().signal) {
    return s.sdk.last.options.canUseTool!(
      'Bash',
      { command: 'npm test' },
      {
        signal,
        toolUseID: 'toolu_7',
        suggestions: [
          {
            type: 'addRules',
            rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }],
            behavior: 'allow',
            destination: 'localSettings',
          },
        ],
      },
    )
  }

  it('asks with allow once, always allow naming its command and where, and deny', async () => {
    const answer = ask()
    await settle()
    expect(target.asked[0]!.request).toMatchObject({
      toolCallId: 'toolu_7',
      toolEntryId: 't:toolu_7',
      options: [
        { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        {
          id: 'allow-with-updates',
          name: 'Always allow `npm test` in this project',
          kind: 'allow_always',
        },
        { id: 'reject', name: 'Deny, and say what to do instead', kind: 'reject_once' },
      ],
    })
    expect(target.entry('t:toolu_7')).toMatchObject({
      kind: 'tool',
      title: 'npm test',
      status: 'pending',
    })
    target.asked[0]!.answer({ optionId: 'allow-once' })
    expect(await answer).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'npm test' },
      toolUseID: 'toolu_7',
    })
    expect(target.entry('t:toolu_7')).toMatchObject({ status: 'in_progress' })
  })

  it('leaves every call auto mode could not check to the user (#13979)', async () => {
    const kettu = { type: 'http' as const, name: 'kettu', url: 'http://127.0.0.1:9/mcp' }
    const mcpServers = [{ ...kettu, headers: [], autoAllow: ['set_plan'] }]
    const { sessionId } = await s.connection.newSession('/repo', { mcpServers, fullAccess: true })
    const { askWhenAutoModeCannotCheck, canUseTool, permissionMode } = s.sdk.last.options
    expect(askWhenAutoModeCannotCheck).toBe(true)
    expect(permissionMode).toBe(process.getuid?.() === 0 ? 'default' : 'bypassPermissions')
    const child = new Target()
    s.connection.register(sessionId, target)
    s.connection.register('child', child)
    Reflect.get(s.connection, 'children').set('child', sessionId)
    Reflect.get(s.connection, 'sessions').get(sessionId).stepApprovedTools.add('t1')
    const suggestions = [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' } as const]
    const unchecked = { signal: new AbortController().signal, autoModeUnchecked: true, suggestions }
    const call = (toolUseID: string, name = 'Bash', agentID?: string) =>
      canUseTool!(name, {}, { ...unchecked, toolUseID, agentID })
    const calls = [call('t1'), call('t2', 'mcp__kettu__set_plan'), call('t3', 'Bash', 'child')]
    await settle()
    expect([target.asked.length, child.asked.length]).toEqual([2, 1])
    for (const [i, { request, answer }] of [...target.asked, ...child.asked].entries()) {
      expect(request).toMatchObject({ toolCallId: `t${i + 1}`, mustAsk: true })
      expect(request.options.map(({ kind }) => kind)).toEqual(['allow_once', 'reject_once'])
      answer({ optionId: i === 1 ? 'reject' : 'allow-once' })
    }
    expect((await Promise.all(calls)).map((r) => r.behavior)).toEqual(['allow', 'deny', 'allow'])
    await s.connection.newSession('/repo', { hidden: 'side' })
    expect(s.sdk.last.options.askWhenAutoModeCannotCheck).toBeUndefined()
  })

  it('adds the suggested rules for always allow, and denies a rejection or a cancel', async () => {
    let answer = ask()
    await settle()
    target.asked[0]!.answer({ optionId: 'allow-with-updates' })
    expect(await answer).toMatchObject({
      behavior: 'allow',
      updatedPermissions: [{ type: 'addRules', destination: 'localSettings' }],
    })
    answer = ask()
    await settle()
    target.asked[1]!.answer({ optionId: 'reject' })
    expect(await answer).toMatchObject({ behavior: 'deny' })
    answer = ask()
    await settle()
    target.asked[2]!.answer('cancelled')
    expect(await answer).toMatchObject({ behavior: 'deny' })
  })

  it('auto-allows mid-turn and subagent tool callbacks after switching to bypassPermissions, while keeping questions, plans, and PLUG-7 denials', async () => {
    if (process.getuid?.() === 0) return
    await s.connection.setConfigOption(sessionId, 'mode', 'plan')

    // 注册一个原生子代理 target，模拟主会话在 plan 模式下派生的子代理。
    const subTarget = new Target()
    const childId = 'agent-sub-1'
    s.connection.register(childId, subTarget)
    ;(s.connection as unknown as { children: Map<string, string> }).children.set(childId, sessionId)

    await s.connection.setConfigOption(sessionId, 'mode', 'bypassPermissions')

    // 主会话和子代理若仍触发普通工具 canUseTool，均自动放行且不弹出审批卡。
    const mainAllowed = await s.sdk.last.options.canUseTool!(
      'Bash',
      { command: 'npm test' },
      { signal: new AbortController().signal, toolUseID: 'toolu_bypass_main' },
    )
    expect(mainAllowed).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'npm test' },
      toolUseID: 'toolu_bypass_main',
    })

    const subAllowed = await s.sdk.last.options.canUseTool!(
      'Bash',
      { command: 'git status' },
      { signal: new AbortController().signal, toolUseID: 'toolu_bypass_sub', agentID: childId },
    )
    expect(subAllowed).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'git status' },
      toolUseID: 'toolu_bypass_sub',
    })
    expect(target.asked).toHaveLength(0)
    expect(subTarget.asked).toHaveLength(0)

    // PLUG-7：插件预检拒绝时必须返回 deny，不放行。
    const guarded = new Target()
    const guardedTarget: SessionTarget = Object.assign(guarded, {
      hasPermissionPlugins: () => true,
      checkPermissionPlugin: async () => ({ optionId: 'reject' }),
    })
    s.connection.register(sessionId, guardedTarget)
    const pluginDenied = await s.sdk.last.options.canUseTool!(
      'Bash',
      { command: 'rm -rf build' },
      { signal: new AbortController().signal, toolUseID: 'toolu_bypass_deny' },
    )
    expect(pluginDenied).toMatchObject({ behavior: 'deny', toolUseID: 'toolu_bypass_deny' })
    expect(guarded.asked).toHaveLength(0)
    s.connection.register(sessionId, target)

    // AskUserQuestion 和 ExitPlanMode 仍保留给用户确认，不自动放行。
    const questionPending = s.sdk.last.options.canUseTool!(
      'AskUserQuestion',
      {
        questions: [
          {
            question: 'Proceed?',
            header: 'Confirm',
            options: [{ label: 'Yes', description: '' }],
            multiSelect: false,
          },
        ],
      },
      { signal: new AbortController().signal, toolUseID: 'toolu_bypass_q' },
    )
    await settle()
    expect(target.asked).toHaveLength(1)
    target.asked[0]!.answer({ optionId: 'answer:0' })
    expect(await questionPending).toMatchObject({ behavior: 'allow' })
  })

  function askQuestions(questions: unknown[]) {
    return s.sdk.last.options.canUseTool!(
      'AskUserQuestion',
      { questions },
      { signal: new AbortController().signal, toolUseID: 'toolu_q' },
    )
  }

  const which = {
    question: 'Fix it here or in a separate session?',
    header: 'Where',
    options: [
      { label: 'Fix it here', description: '' },
      { label: 'Separate session', description: 'Keeps this change small' },
    ],
    multiSelect: false,
  }

  const several = {
    ...which,
    question: 'Which checks should run?',
    header: 'Checks',
    multiSelect: true,
  }
  const checks = {
    ...several,
    options: [
      { label: 'Lint', description: '' },
      { label: 'Types', description: '' },
      { label: 'Tests', description: '' },
    ],
  }
  const second = { ...which, question: 'Add a test?', header: 'Test' }

  it('asks all of AskUserQuestion questions as one request and answers with the labels', async () => {
    const answer = askQuestions([which, second])
    await settle()
    expect(target.asked).toHaveLength(1)
    const { request } = target.asked[0]!
    expect(request.options).toEqual([
      { id: 'answer:0', name: 'Fix it here', kind: 'allow_once' },
      {
        id: 'answer:1',
        name: 'Separate session',
        kind: 'allow_once',
        description: 'Keeps this change small',
      },
      { id: 'other', name: 'Something else…', kind: 'reject_once' },
    ])
    expect(request.questions).toEqual([
      {
        header: 'Where',
        question: which.question,
        multiSelect: false,
        options: [
          { label: 'Fix it here' },
          { label: 'Separate session', description: 'Keeps this change small' },
        ],
        allowsText: true,
        secret: false,
      },
      expect.objectContaining({ header: 'Test', question: 'Add a test?' }),
    ])
    expect(target.entry('t:toolu_q')).toMatchObject({
      title: 'Where',
      question: 'Fix it here or in a separate session?',
    })
    target.asked[0]!.answer({
      answers: [
        { question: 1, choices: [0] },
        { question: 0, choices: [1] },
      ],
    })
    expect(await answer).toEqual({
      behavior: 'allow',
      updatedInput: {
        questions: [which, second],
        answers: { [which.question]: 'Separate session', 'Add a test?': 'Fix it here' },
      },
      toolUseID: 'toolu_q',
    })
    expect(target.entry('t:toolu_q')).toMatchObject({ status: 'in_progress' })
  })

  it('joins the labels of a multi-select question and takes typed text as an answer', async () => {
    const answer = askQuestions([checks, which])
    await settle()
    expect(target.asked[0]!.request.questions?.[0]).toMatchObject({ multiSelect: true })
    target.asked[0]!.answer({
      answers: [
        { question: 0, choices: [2, 0], text: 'and a build' },
        { question: 1, choices: [], text: 'In a new branch' },
      ],
    })
    expect(await answer).toMatchObject({
      behavior: 'allow',
      updatedInput: {
        answers: {
          [checks.question]: 'Lint, Tests, and a build',
          [which.question]: 'In a new branch',
        },
      },
    })
  })

  it('leaves a skipped question out, and tells Claude Code when every one was skipped', async () => {
    let answer = askQuestions([which, second])
    await settle()
    target.asked[0]!.answer({ answers: [{ question: 1, choices: [1] }] })
    expect(await answer).toMatchObject({
      behavior: 'allow',
      updatedInput: { answers: { 'Add a test?': 'Separate session' } },
    })
    answer = askQuestions([which, second])
    await settle()
    target.asked[1]!.answer({ answers: [] })
    expect(await answer).toMatchObject({ behavior: 'deny', message: QUESTIONS_SKIPPED })
  })

  it('still takes an option id from a client that does not know the questions', async () => {
    let answer = askQuestions([which, second])
    await settle()
    target.asked[0]!.answer({ optionId: 'answer:1' })
    expect(await answer).toMatchObject({
      behavior: 'allow',
      updatedInput: { answers: { [which.question]: 'Separate session' } },
    })
    answer = askQuestions([which, second])
    await settle()
    target.asked[1]!.answer({ optionId: 'other' })
    expect(await answer).toMatchObject({ behavior: 'deny', message: ANSWER_IN_REPLY })
  })

  it('lets the user answer in their next message, and turns down a question it cannot show', async () => {
    let answer = askQuestions([which])
    await settle()
    target.asked[0]!.answer({ optionId: 'other' })
    expect(await answer).toMatchObject({ behavior: 'deny', message: ANSWER_IN_REPLY })
    answer = askQuestions([{ question: 'Free text?', header: '', options: [] }])
    expect(await answer).toMatchObject({ behavior: 'deny', message: QUESTION_UNREADABLE })
  })

  it('withdraws a request Claude Code no longer waits for', async () => {
    const abort = new AbortController()
    const answer = ask(abort.signal)
    await settle()
    abort.abort(new Error('interrupted'))
    expect(await answer).toMatchObject({ behavior: 'deny' })
  })

  it("offers no always allow that Claude Code holds back, nor for a plan's approval", async () => {
    const suppressed = s.sdk.last.options.canUseTool!(
      'Bash',
      { command: 'rm -rf x' },
      {
        signal: new AbortController().signal,
        toolUseID: 'toolu_8',
        suggestions: [
          {
            type: 'addRules',
            rules: [{ toolName: 'Bash' }],
            behavior: 'allow',
            destination: 'userSettings',
          },
        ],
        suppressAlwaysAllowRule: true,
      },
    )
    await settle()
    expect(target.asked[0]!.request.options.map((option) => option.kind)).toEqual([
      'allow_once',
      'reject_once',
    ])
    target.asked[0]!.answer({ optionId: 'reject' })
    await suppressed
    const plan = s.sdk.last.options.canUseTool!(
      'ExitPlanMode',
      { plan: 'Do it' },
      {
        signal: new AbortController().signal,
        toolUseID: 'toolu_9',
      },
    )
    await settle()
    expect(target.asked[1]!.request.options.map((option) => option.id)).toEqual([
      'exit-plan-auto',
      'exit-plan-accept-edits',
      'exit-plan-default',
      'reject',
    ])
    target.asked[1]!.answer({ optionId: 'exit-plan-accept-edits' })
    expect(await plan).toMatchObject({
      behavior: 'allow',
      updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
    })
  })

  function exitPlan(toolUseID: string, plan = 'Do it') {
    return s.sdk.last.options.canUseTool!(
      'ExitPlanMode',
      { plan },
      { signal: new AbortController().signal, toolUseID },
    )
  }

  const preferred = (index: number) =>
    target.asked[index]!.request.options.find((option) => option.preferred)?.id

  it('asks with the plan, starting with the mode the session used before it planned', async () => {
    await s.connection.setConfigOption(sessionId, 'mode', 'acceptEdits')
    await s.connection.setConfigOption(sessionId, 'mode', 'plan')
    const answer = exitPlan('toolu_p1', '# Plan\n\n1. Edit')
    await settle()
    expect(target.asked[0]!.request.plan).toBe('# Plan\n\n1. Edit')
    expect(preferred(0)).toBe('exit-plan-accept-edits')
    target.asked[0]!.answer({ optionId: 'exit-plan-auto' })
    await answer
    // Approved in Auto, the next plan starts with Auto.
    await s.connection.setConfigOption(sessionId, 'mode', 'plan')
    void exitPlan('toolu_p2')
    await settle()
    expect(preferred(1)).toBe('exit-plan-auto')
  })

  it("starts with the agent's start mode for a session that started in plan mode", async () => {
    target.start = 'acceptEdits'
    await s.connection.setConfigOption(sessionId, 'mode', 'plan')
    void exitPlan('toolu_p1')
    await settle()
    expect(preferred(0)).toBe('exit-plan-accept-edits')
    target.start = 'bypassPermissions'
    void exitPlan('toolu_p2')
    await settle()
    expect(preferred(1)).toBe('exit-plan-default')
  })

  it('keeps planning with the note, so Claude Code stays in plan mode and revises', async () => {
    await s.connection.setConfigOption(sessionId, 'mode', 'plan')
    const answer = exitPlan('toolu_p1')
    await settle()
    target.asked[0]!.answer({ optionId: 'reject', note: 'Keep the old API' })
    expect(await answer).toEqual({
      behavior: 'deny',
      message:
        'The user wants you to keep planning and revise the plan. Their note: Keep the old API',
      toolUseID: 'toolu_p1',
    })
    const config = await s.connection.setConfigOption(sessionId, 'effort', 'default')
    expect(config.find((option) => option.id === 'mode')?.value).toBe('plan')
  })

  it('keeps a plan sent back as its first Markdown, for the next plan to compare with', async () => {
    const plan = '# Plan\n\n1. Edit'
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        assistant(query, 'msg_1', [
          { type: 'tool_use', id: 'toolu_p1', name: 'ExitPlanMode', input: { plan } },
        ]),
      )
      query.emit(
        toolResult(
          query,
          'toolu_p1',
          'The user wants you to keep planning and revise the plan. Their note: Keep the old API',
          true,
        ),
      )
      query.finish()
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    const entry = target.entries().find((e) => e.id === 't:toolu_p1')
    expect(entry).toMatchObject({ kind: 'tool', status: 'failed' })
    expect(planMarkdown(entry as ToolEntry)).toBe(plan)
  })

  function elicit(request: Record<string, unknown>) {
    return s.sdk.last.options.onElicitation!(
      { serverName: 'linear', message: 'Sign in to Linear', ...request },
      { signal: new AbortController().signal, requestId: 'req-1' },
    )
  }

  it("answers an MCP server's form with the values the user submitted", async () => {
    const answer = elicit({
      mode: 'form',
      displayName: 'Linear',
      requestedSchema: {
        type: 'object',
        properties: { team: { type: 'string', enum: ['eng', 'ops'] } },
        required: ['team'],
      },
    })
    await settle()
    const { request } = target.asked[0]!
    expect(request.elicitation).toEqual({
      kind: 'form',
      server: 'Linear',
      message: 'Sign in to Linear',
      fields: [
        {
          key: 'team',
          title: 'team',
          required: true,
          type: 'choice',
          choices: [
            { value: 'eng', label: 'eng' },
            { value: 'ops', label: 'ops' },
          ],
        },
      ],
    })
    expect(target.entry(request.toolEntryId)).toMatchObject({
      kind: 'tool',
      title: 'Linear needs some details',
      status: 'pending',
      elicitation: { server: 'Linear', kind: 'form' },
    })
    target.asked[0]!.answer({ values: { team: 'ops' } })
    expect(await answer).toEqual({ action: 'accept', content: { team: 'ops' } })
    expect(target.entry(request.toolEntryId)).toMatchObject({ status: 'completed' })
  })

  it('keeps an opened page in progress until its server reports it done', async () => {
    const answer = elicit({ mode: 'url', url: 'https://linear.app/auth', elicitationId: 'el-1' })
    await settle()
    const { request } = target.asked[0]!
    expect(request.elicitation).toMatchObject({ kind: 'url', url: 'https://linear.app/auth' })
    target.asked[0]!.answer({ optionId: 'accept' })
    expect(await answer).toEqual({ action: 'accept' })
    expect(target.entry(request.toolEntryId)).toMatchObject({
      status: 'in_progress',
      elicitation: { server: 'linear', kind: 'url', url: 'https://linear.app/auth' },
    })
    s.sdk.last.emit({
      type: 'system',
      subtype: 'elicitation_complete',
      mcp_server_name: 'linear',
      elicitation_id: 'el-1',
      uuid: 'u-1',
      session_id: sessionId,
    } as SdkMessage)
    await settle()
    expect(target.entry(request.toolEntryId)).toMatchObject({ status: 'completed' })
  })

  it('declines a page that is not a web page, and a form it cannot show, without asking', async () => {
    expect(await elicit({ mode: 'url', url: 'file:///etc/passwd' })).toEqual({ action: 'decline' })
    expect(
      await elicit({
        mode: 'form',
        requestedSchema: { type: 'object', properties: { a: { type: 'object' } } },
      }),
    ).toEqual({ action: 'decline' })
    expect(target.asked).toHaveLength(0)
  })
})

describe('sessions', () => {
  it('replays a long history in slices, live messages after it, and stops when told', async () => {
    const s = await setup()
    s.sdk.history.set(
      'long',
      Array.from({ length: 3_000 }, (_, i) => ({
        type: 'user' as const,
        uuid: `u${i}`,
        session_id: 'long',
        parent_tool_use_id: null,
        message: { role: 'user', content: `Prompt ${i}` },
      })) as never,
    )
    const turnOfLoop = () => new Promise<void>((resolve) => setImmediate(resolve))
    const halfway = async (target: Target): Promise<void> => {
      const until = Date.now() + 10_000
      while (target.entries().length === 0 && Date.now() < until) await turnOfLoop()
      expect(target.entries().length).toBeGreaterThan(0)
      expect(target.entries().length).toBeLessThan(3_000)
    }
    const target = new Target()
    target.replaying = true
    s.connection.register('long', target)
    const loading = s.connection.loadSession('long', '/repo')
    await halfway(target)
    s.sdk.last.emit(assistant(s.sdk.last, 'live', [{ type: 'text', text: 'Live reply' }]))
    await loading
    target.replaying = false
    await settle()
    expect(target.entries()).toHaveLength(3_001)
    expect(target.entries().at(-1)).toMatchObject({ kind: 'agent', markdown: 'Live reply' })

    const stopped = new Target()
    stopped.replaying = true
    s.connection.register('long', stopped)
    const abort = new AbortController()
    const again = s.connection.loadSession('long', '/repo', { signal: abort.signal })
    again.catch(() => {})
    await halfway(stopped)
    abort.abort(new Error('stop'))
    await expect(again).rejects.toThrow('stop')
    expect(stopped.entries().length).toBeLessThan(3_000)
  })

  it('replays a history into the thread, images and file links included', async () => {
    const s = await setup()
    const history: StoredMessage[] = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 'h1',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'Look at this' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
            },
            { type: 'text', text: '[@a.ts](file:///repo/a.ts)' },
            { type: 'text', text: '\n<context ref="file:///repo/a.ts">\nconst a = 1\n</context>' },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 'h1',
        parent_tool_use_id: null,
        message: {
          id: 'msg_1',
          content: [
            { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/repo/a.ts' } },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u2',
        session_id: 'h1',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '1\tconst a = 1' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'a2',
        session_id: 'h1',
        parent_tool_use_id: null,
        message: { id: 'msg_2', content: [{ type: 'text', text: 'It sets a.' }] },
      },
    ]
    s.sdk.history.set('h1', history)
    const target = new Target()
    target.replaying = true
    s.connection.register('h1', target)
    await s.connection.loadSession('h1', '/repo')
    expect(s.sdk.last.options.resume).toBe('h1')
    const entries = target.entries()
    expect(entries.map((entry) => [entry.kind, entry.id])).toEqual([
      ['user', 'm:u1'],
      ['tool', 't:toolu_1'],
      ['agent', 'm:msg_2'],
    ])
    expect(entries[0]).toMatchObject({
      content: [
        { type: 'text', text: 'Look at this' },
        {
          type: 'ref',
          ref: {
            kind: 'attachment',
            attachment: { type: 'image', sent: 'image', mimeType: 'image/png' },
          },
        },
        {
          type: 'ref',
          ref: { kind: 'attachment', attachment: { type: 'file', name: 'a.ts', sent: 'embedded' } },
        },
      ],
    })
    expect(target.effects).toContainEqual(
      expect.objectContaining({ kind: 'replayImage', entryId: 'm:u1', data: 'iVBORw0KGgo=' }),
    )
    expect(entries[1]).toMatchObject({ title: 'Read a.ts', status: 'completed' })
    expect(entries[2]).toMatchObject({ markdown: 'It sets a.', streaming: false })
  })

  it('cannot resume a session with no history, which the host starts again', async () => {
    const s = await setup()
    s.sdk.initError = () => new Error('No conversation found with session ID: gone')
    const error = await s.connection.resumeSession('gone', '/repo').catch((e: unknown) => e)
    expect(error).toMatchObject({ kind: 'agent_error', code: -32002 })
  })

  it('says so at a first message too when the project got another folder', async () => {
    const s = await setup()
    await s.connection.resumeSession('gone', '/repo', { folderMoved: true })
    s.sdk.queries.at(-1)!.close()
    await new Promise((resolve) => setTimeout(resolve, 0))
    s.sdk.initError = () => new Error('No conversation found with session ID: gone')
    const queries = s.sdk.queries.length
    await expect(s.connection.prompt('gone', [{ type: 'text', text: 'Hi' }])).rejects.toMatchObject(
      { code: -32002 },
    )
    expect(s.sdk.queries).toHaveLength(queries + 1)
  })

  it('detects missing-session stderr when initialization fails with a generic exit error', async () => {
    const s = await setup()
    s.sdk.initError = (query) => {
      const child = query.process as FakeChild
      child.stderr.write('No conversation found with session ID: gone-stderr\n')
      return new Error('Claude Code process exited with code 1')
    }
    const error = await s.connection.resumeSession('gone-stderr', '/repo').catch((e: unknown) => e)
    expect(error).toMatchObject({
      kind: 'agent_error',
      code: -32002,
      message: expect.stringContaining('No conversation found with session ID: gone-stderr'),
    })
  })

  it('forks from a reply by its message, as this connection or the history knows it', async () => {
    const s = await setup()
    const target = new Target()
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, target)
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    await s.connection.forkSession(
      sessionId,
      '/repo',
      {},
      { messageId: 'msg_1', text: 'Done.', occurrence: 1 },
    )
    expect(s.sdk.calls.find((call) => call.method === 'forkSession')?.args).toEqual([
      sessionId,
      { dir: '/repo', upToMessageId: 'uuid-1' },
    ])
    expect(s.sdk.last.options.resume).toBe(`fork-of-${sessionId}`)
  })

  it('finds the message an adapter-era thread names by its text and occurrence', async () => {
    const s = await setup()
    const reply = (uuid: string, id: string, text: string): StoredMessage => ({
      type: 'assistant',
      uuid,
      session_id: 'old',
      parent_tool_use_id: null,
      message: { id, content: [{ type: 'text', text }] },
    })
    s.sdk.history.set('old', [reply('a1', 'msg_a', 'Done.'), reply('a2', 'msg_b', 'Done.')])
    await s.connection.forkSession(
      'old',
      '/repo',
      {},
      { messageId: 'acp-7', text: 'Done.', occurrence: 2 },
    )
    expect(s.sdk.calls.find((call) => call.method === 'forkSession')?.args[1]).toEqual({
      dir: '/repo',
      upToMessageId: 'a2',
    })
    await expect(
      s.connection.forkSession(
        'old',
        '/repo',
        {},
        { messageId: 'acp-8', text: 'Other', occurrence: 1 },
      ),
    ).rejects.toBeInstanceOf(AgentRequestError)
  })

  it('locates pre-compaction assistant messages from the on-disk transcript after multiple auto-compactions', async () => {
    const config = await mkdtemp(path.join(os.tmpdir(), 'kettu-claude-fork-compact-'))
    dirs.push(config)
    const s = await setup({ CLAUDE_CONFIG_DIR: config })
    const folder = path.join(config, 'projects', '-repo')
    await mkdir(folder, { recursive: true })
    const lines = (records: unknown[]) => records.map((r) => JSON.stringify(r)).join('\n')

    await writeFile(
      path.join(folder, 'compacted.jsonl'),
      lines([
        {
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          message: { role: 'user', content: [{ type: 'text', text: 'Turn 1' }] },
        },
        {
          type: 'assistant',
          uuid: 'a1-think',
          parentUuid: 'u1',
          message: { id: 'msg_pre_1', content: [{ type: 'thinking', thinking: 'step' }] },
        },
        {
          type: 'assistant',
          uuid: 'a1-text',
          parentUuid: 'a1-think',
          message: { id: 'msg_pre_1', content: [{ type: 'text', text: 'Done.' }] },
        },
        {
          type: 'system',
          subtype: 'compact_boundary',
          uuid: 'cb1',
          parentUuid: null,
          logicalParentUuid: 'a1-text',
        },
        {
          type: 'user',
          uuid: 'cs1',
          parentUuid: 'cb1',
          isCompactSummary: true,
          message: {
            role: 'user',
            content: 'This session is being continued from a previous conversation.',
          },
        },
        {
          type: 'user',
          uuid: 'u2',
          parentUuid: 'cs1',
          message: { role: 'user', content: [{ type: 'text', text: 'Turn 2' }] },
        },
        {
          type: 'assistant',
          uuid: 'a2',
          parentUuid: 'u2',
          message: { id: 'msg_pre_2', content: [{ type: 'text', text: 'Middle' }] },
        },
        // Second auto-compaction without logicalParentUuid breaks the immediate parent chain.
        {
          type: 'system',
          subtype: 'compact_boundary',
          uuid: 'cb2',
          parentUuid: null,
        },
        {
          type: 'user',
          uuid: 'cs2',
          parentUuid: 'cb2',
          isCompactSummary: true,
          message: {
            role: 'user',
            content: 'This session is being continued from a previous conversation.',
          },
        },
        {
          type: 'user',
          uuid: 'u3',
          parentUuid: 'cs2',
          message: { role: 'user', content: [{ type: 'text', text: 'Turn 3' }] },
        },
        {
          type: 'assistant',
          uuid: 'a3',
          parentUuid: 'u3',
          message: { id: 'msg_post_3', content: [{ type: 'text', text: 'Done.' }] },
        },
      ]),
    )

    // SDK getSessionMessages only returns post-compaction messages after the latest boundary.
    s.sdk.history.set('compacted', [
      {
        type: 'assistant',
        uuid: 'a3',
        session_id: 'compacted',
        parent_tool_use_id: null,
        message: { id: 'msg_post_3', content: [{ type: 'text', text: 'Done.' }] },
      },
    ])

    await s.connection.forkSession(
      'compacted',
      '/repo',
      {},
      { messageId: 'msg_pre_1', text: 'Done.', occurrence: 1 },
    )
    expect(s.sdk.calls.filter((call) => call.method === 'forkSession').at(-1)?.args).toEqual([
      'compacted',
      { dir: '/repo', upToMessageId: 'a1-text' },
    ])

    await s.connection.forkSession(
      'compacted',
      '/repo',
      {},
      { messageId: 'msg_pre_2', text: 'Middle', occurrence: 1 },
    )
    expect(s.sdk.calls.filter((call) => call.method === 'forkSession').at(-1)?.args).toEqual([
      'compacted',
      { dir: '/repo', upToMessageId: 'a2' },
    ])

    // Text + occurrence fallback resolves the pre-compaction first occurrence rather than a3.
    await s.connection.forkSession(
      'compacted',
      '/repo',
      {},
      { messageId: 'acp-legacy', text: 'Done.', occurrence: 1 },
    )
    expect(s.sdk.calls.filter((call) => call.method === 'forkSession').at(-1)?.args).toEqual([
      'compacted',
      { dir: '/repo', upToMessageId: 'a1-text' },
    ])
  })

  it('opens a hidden titles session in bare mode without tools, MCP, plugins, or hooks, and removes it', async () => {
    const s = await setup()
    const { sessionId } = await s.connection.newSession('/repo', {
      hidden: 'titles',
      localPlugins: ['/plugin'],
      mcpServers: [{ type: 'http', name: 'kettu', url: 'http://127.0.0.1:9/mcp', headers: [] }],
    })
    const query = s.sdk.last
    expect(query.options).toMatchObject({
      persistSession: false,
      settingSources: [],
      tools: [],
      strictMcpConfig: true,
    })
    expect(typeof query.options.systemPrompt).toBe('string')
    expect(query.options.plugins).toBeUndefined()
    expect(query.mcpServers).toBeUndefined()
    expect(query.flagSettings).toEqual({ disableAllHooks: true })
    await s.connection.removeHidden(sessionId, () => {})
    expect(query.closed).toBe(true)
    expect(s.sdk.calls.map((call) => call.method)).not.toContain('deleteSession')
  })

  it('forwards setPromptSuggestionsPaused and ignores unsupported older CLI errors', async () => {
    const s = await setup()
    const { sessionId } = await s.connection.newSession('/repo', { suggestions: true })
    await s.connection.setPromptSuggestionsPaused!(sessionId, true)
    await s.connection.setPromptSuggestionsPaused!(sessionId, false)
    expect(s.sdk.last.calls.filter((c) => c.method === 'setPromptSuggestionsPaused')).toEqual([
      { method: 'setPromptSuggestionsPaused', args: [true] },
      { method: 'setPromptSuggestionsPaused', args: [false] },
    ])
    s.sdk.last.setPromptSuggestionsPaused = async () => {
      throw new Error('unsupported control subtype')
    }
    await expect(s.connection.setPromptSuggestionsPaused!(sessionId, true)).resolves.toBeUndefined()
  })

  it('auto-allows safe Kettu gateway lookups and autoAllow tools via call_kettu_tool while still asking for privileged tools', async () => {
    const s = await setup()
    const target = new Target()
    const { sessionId } = await s.connection.newSession('/repo', {
      mcpServers: [
        {
          type: 'http',
          name: 'kettu',
          url: 'http://127.0.0.1:9/mcp',
          headers: [],
          autoAllow: ['read_memory'],
        },
      ],
    })
    s.connection.register(sessionId, target)
    // Schema lookup (no arguments) is read-only and auto-allowed.
    const lookup = await s.sdk.last.options.canUseTool!(
      'mcp__kettu__call_kettu_tool',
      { tool: 'terminal_run' },
      { signal: new AbortController().signal, toolUseID: 'tu-1' },
    )
    expect(lookup).toMatchObject({ behavior: 'allow' })
    // Calling a tool listed in kettu's autoAllow is auto-allowed.
    const safe = await s.sdk.last.options.canUseTool!(
      'mcp__kettu__call_kettu_tool',
      { tool: 'read_memory', arguments: { layer: 'project', id: 'foo' } },
      { signal: new AbortController().signal, toolUseID: 'tu-2' },
    )
    expect(safe).toMatchObject({ behavior: 'allow' })
    expect(target.asked).toHaveLength(0)
    // Calling a privileged tool or an external server still asks the user.
    const pending1 = s.sdk.last.options.canUseTool!(
      'mcp__kettu__call_kettu_tool',
      { tool: 'terminal_run', arguments: { command: 'rm -rf /tmp/x' } },
      { signal: new AbortController().signal, toolUseID: 'tu-3' },
    )
    await settle()
    expect(target.asked).toHaveLength(1)
    target.asked[0]!.answer('cancelled')
    await pending1

    const pending2 = s.sdk.last.options.canUseTool!(
      'mcp__kettu__call_kettu_tool',
      { server: 'other', tool: 'read_memory', arguments: {} },
      { signal: new AbortController().signal, toolUseID: 'tu-4' },
    )
    await settle()
    expect(target.asked).toHaveLength(2)
    target.asked[1]!.answer('cancelled')
    await pending2
  })

  it('omits bare mcp__kettu__* allowedTools and routes auto-allow through PreToolUse and canUseTool without shadowing gated tools (#6825)', async () => {
    const s = await setup()
    const target = new Target()
    const { sessionId } = await s.connection.newSession('/repo', {
      mcpServers: [
        {
          type: 'http',
          name: 'kettu',
          url: 'http://127.0.0.1:9/mcp',
          headers: [],
          autoAllow: [
            'set_plan',
            'read_artifact',
            'ssh_exec',
            'change_settings',
            'install_extension',
            'call_kettu_tool',
          ],
        },
        {
          type: 'http',
          name: 'docs.internal',
          url: 'http://127.0.0.1:10/mcp',
          headers: [],
          autoAllow: ['search_docs'],
        },
        {
          type: 'http',
          name: 'github',
          url: 'https://api.githubcopilot.com/mcp/',
          headers: [],
        },
      ],
    })
    const query = s.sdk.last
    // No bare mcp__* entries are passed in allowedTools (prevents CLAUDE_SDK_CAN_USE_TOOL_SHADOWED).
    expect(query.options.allowedTools).toBeUndefined()
    const preToolUseMatcher = query.options.hooks?.PreToolUse?.[0]
    expect(preToolUseMatcher?.matcher).toBe('^mcp__(?:kettu|docs\\.internal)__')
    const preToolUse = preToolUseMatcher?.hooks[0]
    expect(preToolUse).toBeTypeOf('function')

    const firePre = (
      toolName: string,
      toolInput: unknown,
      toolUseId: string,
      agentId?: string,
      signal: AbortSignal = new AbortController().signal,
    ) => {
      const hookInput: PreToolUseHookInput = {
        hook_event_name: 'PreToolUse',
        session_id: sessionId,
        tool_name: toolName,
        tool_input: toolInput,
        tool_use_id: toolUseId,
        ...(agentId ? { agent_id: agentId } : {}),
      }
      return preToolUse!(hookInput, toolUseId, { signal })
    }

    // Fail closed before a target is registered so PreToolUse never auto-allows an unknown session.
    expect(await firePre('mcp__kettu__set_plan', { steps: [] }, 'tu-unregistered')).toEqual({})

    s.connection.register(sessionId, target)

    // Auto-allowed Kettu and HTTP server tools are approved via PreToolUse without prompting or
    // leaking thread entries for rowless tools such as set_plan.
    for (const tool of [
      'mcp__kettu__set_plan',
      'mcp__kettu__read_artifact',
      'mcp__kettu__ssh_exec',
      'mcp__kettu__change_settings',
      'mcp__kettu__install_extension',
      'mcp__docs.internal__search_docs',
    ]) {
      expect(await firePre(tool, {}, `tu-${tool}`)).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
        },
      })
    }
    expect(target.asked).toHaveLength(0)
    expect(target.entries()).toHaveLength(0)

    // Non-autoAllow gated tools (e.g. delete_artifact, terminal_run) are not approved in PreToolUse
    // and fall through to canUseTool for user confirmation.
    expect(await firePre('mcp__kettu__delete_artifact', { id: 'a1' }, 'tu-del')).toEqual({})
    expect(await firePre('mcp__kettu__terminal_run', { command: 'rm -rf x' }, 'tu-term')).toEqual(
      {},
    )
    const pendingDelete = query.options.canUseTool!(
      'mcp__kettu__delete_artifact',
      { id: 'a1' },
      { signal: new AbortController().signal, toolUseID: 'tu-del' },
    )
    await settle()
    expect(target.asked).toHaveLength(1)
    target.asked[0]!.answer('cancelled')
    expect(await pendingDelete).toMatchObject({ behavior: 'deny', toolUseID: 'tu-del' })

    // Even when call_kettu_tool itself is listed in autoAllow (tiered mode), PreToolUse unwraps it:
    // schema lookups and autoAllow Kettu targets are allowed; gated Kettu tools and external servers
    // fall through to canUseTool.
    expect(
      await firePre('mcp__kettu__call_kettu_tool', { tool: 'delete_artifact' }, 'tu-gw-schema'),
    ).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    })
    expect(
      await firePre(
        'mcp__kettu__call_kettu_tool',
        { tool: 'read_artifact', arguments: { id: 'a1' } },
        'tu-gw-safe',
      ),
    ).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    })
    expect(
      await firePre(
        'mcp__kettu__call_kettu_tool',
        { tool: 'delete_artifact', arguments: { id: 'a1' } },
        'tu-gw-del',
      ),
    ).toEqual({})
    expect(
      await firePre(
        'mcp__kettu__call_kettu_tool',
        { server: 'github', tool: 'read_artifact', arguments: {} },
        'tu-gw-ext',
      ),
    ).toEqual({})

    // Fallback canUseTool approves direct autoAllow tools: rowless tools (set_plan) stay rowless
    // while normal tools (read_artifact) keep their tool row.
    const beforeRows = target.entries().length
    expect(
      await query.options.canUseTool!(
        'mcp__kettu__set_plan',
        { steps: [{ content: 'Step 1', status: 'in_progress' }] },
        { signal: new AbortController().signal, toolUseID: 'tu-plan-fallback' },
      ),
    ).toEqual({
      behavior: 'allow',
      updatedInput: { steps: [{ content: 'Step 1', status: 'in_progress' }] },
      toolUseID: 'tu-plan-fallback',
    })
    expect(target.entries()).toHaveLength(beforeRows)
    expect(
      await query.options.canUseTool!(
        'mcp__kettu__read_artifact',
        { id: 'a1' },
        { signal: new AbortController().signal, toolUseID: 'tu-read-fallback' },
      ),
    ).toEqual({
      behavior: 'allow',
      updatedInput: { id: 'a1' },
      toolUseID: 'tu-read-fallback',
    })
    expect(target.entries()).toHaveLength(beforeRows + 1)
    expect(target.asked).toHaveLength(1)

    // Bare and server-less sessions omit PreToolUse entirely.
    await s.connection.newSession('/repo', { hidden: 'sample' })
    expect(s.sdk.last.options.allowedTools).toBeUndefined()
    expect(s.sdk.last.options.hooks?.PreToolUse).toBeUndefined()
  })

  it('has Claude Code ask for options that write, whatever rules it saved, but not in full access', async () => {
    const s = await setup()
    const decide = async (command: string, tool = 'Bash') => {
      const hook = s.sdk.last.options.hooks!.PreToolUse!.find(({ matcher }) =>
        matcher?.includes('Bash'),
      )!.hooks[0]!
      const output = await hook(
        {
          hook_event_name: 'PreToolUse',
          session_id: 's',
          tool_name: tool,
          tool_input: { command },
          tool_use_id: 'tu',
        },
        'tu',
        { signal: new AbortController().signal },
      )
      return output.hookSpecificOutput?.permissionDecision
    }
    await s.connection.newSession('/repo')
    expect(await decide('git diff --output=out.txt')).toBe('ask')
    expect(await decide('git diff --output=out.txt', 'PowerShell')).toBe('ask')
    expect(await decide('git status && git add -f .env')).toBe('ask')
    expect(await decide('awk -f script.awk a.txt')).toBe('ask')
    expect(await decide('git diff --stat | head -20')).toBeUndefined()
    expect(await decide('rm -rf build')).toBeUndefined()
    await s.connection.newSession('/repo', { fullAccess: true })
    expect(await decide('git diff --output=out.txt')).toBeUndefined()
  })

  it('stops a tool a plugin stops before it runs, whatever the permission mode', async () => {
    const s = await setup()
    const { sessionId } = await s.connection.newSession('/repo', { fullAccess: true })
    const hook = s.sdk.last.options.hooks!.PreToolUse!.at(-1)!.hooks[0]!
    const shown: string[] = []
    let answer: ToolStop | null = { stop: 'Stopped by the plugin "guard": not here' }
    s.connection.register(
      sessionId,
      Object.assign(new Target(), {
        hasToolPlugins: () => true,
        beforeTool: async (request: PermissionRequest) => {
          shown.push(request.toolCallId)
          return answer
        },
      }),
    )
    const fire = (toolName: string, toolUseId: string, input: Record<string, unknown> = {}) =>
      hook(
        {
          hook_event_name: 'PreToolUse',
          session_id: sessionId,
          tool_name: toolName,
          tool_input: input,
          tool_use_id: toolUseId,
        },
        toolUseId,
        { signal: new AbortController().signal },
      )
    expect(await fire('Bash', 'tu-stop', { command: 'whoami' })).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Stopped by the plugin "guard": not here',
      },
    })
    // The user said yes to what a plugin had them asked; nothing said leaves the mode's own rules.
    answer = { approved: true }
    expect(await fire('Bash', 'tu-yes', { command: 'whoami' })).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    })
    answer = null
    expect(await fire('Read', 'tu-on', { file_path: '/repo/a.ts' })).toEqual({})
    // A question is the user's to answer, not a tool to stop.
    expect(await fire('AskUserQuestion', 'tu-ask', { questions: [] })).toEqual({})
    expect(shown).toEqual(['tu-stop', 'tu-yes', 'tu-on'])
  })

  it('enforces PLUG-7 permission plugins in PreToolUse for auto-allowed Kettu MCP tools without double-checking on fallback (#6825)', async () => {
    const s = await setup()
    const { sessionId } = await s.connection.newSession('/repo', {
      mcpServers: [
        {
          type: 'http',
          name: 'kettu',
          url: 'http://127.0.0.1:9/mcp',
          headers: [],
          autoAllow: ['set_plan', 'ssh_exec'],
        },
      ],
    })
    const query = s.sdk.last
    const preToolUse = query.options.hooks?.PreToolUse?.[0]?.hooks[0]
    expect(preToolUse).toBeTypeOf('function')
    const checks: string[] = []
    let mode: 'deny' | 'allow' | 'cancel' | 'throw' = 'deny'
    const base = new Target()
    const guardedTarget: SessionTarget = Object.assign(base, {
      hasPermissionPlugins: () => true,
      checkPermissionPlugin: async (request: PermissionRequest) => {
        checks.push(request.toolCallId)
        if (mode === 'deny') return { optionId: 'reject', note: 'Blocked by policy plugin' }
        if (mode === 'cancel') return 'cancelled'
        if (mode === 'throw') throw new Error('aborted')
        return null
      },
    })
    s.connection.register(sessionId, guardedTarget)

    const firePre = (toolName: string, toolUseId: string, agentId?: string) =>
      preToolUse!(
        {
          hook_event_name: 'PreToolUse',
          session_id: sessionId,
          tool_name: toolName,
          tool_input: { host: 'prod' },
          tool_use_id: toolUseId,
          ...(agentId ? { agent_id: agentId } : {}),
        },
        toolUseId,
        { signal: new AbortController().signal },
      )

    // 1. Plugin denial blocks the call in PreToolUse with the plugin's reason.
    expect(await firePre('mcp__kettu__ssh_exec', 'tu-deny')).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Blocked by policy plugin',
      },
    })
    expect(checks).toEqual(['tu-deny'])

    // 2. Cancelled or aborted plugin checks fail closed with CANCELLED.
    mode = 'cancel'
    expect(await firePre('mcp__kettu__ssh_exec', 'tu-cancel')).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: CANCELLED,
      },
    })
    mode = 'throw'
    expect(await firePre('mcp__kettu__ssh_exec', 'tu-abort')).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: CANCELLED,
      },
    })

    // 3. Plugin approval allows in PreToolUse and does not re-run checkPermissionPlugin if
    //    canUseTool is also invoked for the same toolUseID.
    mode = 'allow'
    expect(await firePre('mcp__kettu__set_plan', 'tu-once')).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    })
    expect(
      await query.options.canUseTool!(
        'mcp__kettu__set_plan',
        { steps: [] },
        { signal: new AbortController().signal, toolUseID: 'tu-once' },
      ),
    ).toMatchObject({ behavior: 'allow', toolUseID: 'tu-once' })
    expect(checks.filter((id) => id === 'tu-once')).toEqual(['tu-once'])
    expect(base.entries()).toHaveLength(0)

    // 4. Subagent PreToolUse checks the subagent target when registered.
    const subBase = new Target()
    const subChecks: string[] = []
    const subTarget: SessionTarget = Object.assign(subBase, {
      hasPermissionPlugins: () => true,
      checkPermissionPlugin: async (request: PermissionRequest) => {
        subChecks.push(request.toolCallId)
        return { optionId: 'reject' }
      },
    })
    const childId = 'agent-sub-pre'
    s.connection.register(childId, subTarget)
    ;(s.connection as unknown as { children: Map<string, string> }).children.set(childId, sessionId)
    expect(await firePre('mcp__kettu__ssh_exec', 'tu-sub', childId)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: REJECTED,
      },
    })
    expect(subChecks).toEqual(['tu-sub'])
  })

  it("reads plan limits signed in as the user's Claude Code is, with nothing else of theirs", async () => {
    const s = await setup()
    s.sdk.settings = {
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'token' },
      apiKeyHelper: '/usr/local/bin/key',
      hooks: { Stop: [] },
      enabledPlugins: { tools: true },
    }
    await s.connection.newSession('/repo', { hidden: 'limits' })
    const query = s.sdk.last
    expect(query.options.settingSources).toEqual([])
    expect(query.flagSettings).toEqual({
      disableAllHooks: true,
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'token' },
      apiKeyHelper: '/usr/local/bin/key',
    })
  })

  it("runs hidden titles sessions signed in as the user's Claude Code is, without hooks or plugins", async () => {
    const s = await setup()
    s.sdk.settings = {
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'token' },
      apiKeyHelper: '/usr/local/bin/key',
      awsAuthRefresh: '/usr/local/bin/aws-refresh',
      awsCredentialExport: '/usr/local/bin/aws-creds',
      hooks: { Stop: [] },
      permissions: { allow: ['Bash'] },
      enabledPlugins: { tools: true },
    }
    await s.connection.newSession('/repo', { hidden: 'titles' })
    const query = s.sdk.last
    expect(query.options).toMatchObject({ persistSession: false, settingSources: [] })
    expect(query.flagSettings).toEqual({
      disableAllHooks: true,
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'token' },
      apiKeyHelper: '/usr/local/bin/key',
      awsAuthRefresh: '/usr/local/bin/aws-refresh',
      awsCredentialExport: '/usr/local/bin/aws-creds',
    })
    const args = s.spawned.at(-1)!.args.join(' ')
    expect(args).not.toContain('token')
    expect(args).not.toContain('/usr/local/bin/key')
    expect(
      s.sdk.calls.filter((call) => call.method === 'resolveSettings').map((call) => call.args[0]),
    ).toEqual([
      { cwd: '/repo', settingSources: [] },
      { cwd: '/repo', settingSources: ['user'] },
    ])
  })

  it('forwards user model catalog settings alongside sign-in settings to hidden sessions without hooks, permissions, or plugins', async () => {
    const s = await setup()
    const modelPicker = {
      replaceBuiltInOptions: true,
      options: [
        { model: 'auto/deepseek-v4.1-flash[1m]', label: 'DeepSeek V4.1 Flash' },
        { model: 'auto/claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      ],
    }
    const modelSettings = {
      'auto/deepseek-v4.1-flash': { effortLevel: 'low', autoCompactWindow: 200_000 },
    }
    const availableModels = ['auto/deepseek-v4.1-flash[1m]', 'auto/claude-sonnet-4-6']
    const modelOverrides = { 'claude-haiku-4-5': 'us.anthropic.claude-haiku-4-5-v1:0' }
    s.sdk.settings = {
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'token' },
      apiKeyHelper: '/usr/local/bin/key',
      modelPicker,
      modelSettings,
      availableModels,
      modelOverrides,
      model: 'auto/claude-sonnet-4-6',
      hooks: { Stop: [] },
      permissions: { allow: ['Bash'] },
      enabledPlugins: { tools: true },
      extraKnownMarketplaces: { custom: {} },
    }
    const expectedFlags = {
      disableAllHooks: true,
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'token' },
      apiKeyHelper: '/usr/local/bin/key',
      modelPicker,
      modelSettings,
      availableModels,
      modelOverrides,
      model: 'auto/claude-sonnet-4-6',
    }

    await s.connection.newSession('/repo', { hidden: 'titles' })
    expect(s.sdk.last.options).toMatchObject({ persistSession: false, settingSources: [] })
    expect(s.sdk.last.flagSettings).toEqual(expectedFlags)

    await s.connection.newSession('/repo', { hidden: 'limits' })
    expect(s.sdk.last.options).toMatchObject({ persistSession: false, settingSources: [] })
    expect(s.sdk.last.flagSettings).toEqual(expectedFlags)

    s.sdk.script = (query) => {
      query.running()
      query.emit(assistant(query, 'msg_1', [{ type: 'text', text: 'Done.' }]))
      query.finish()
    }
    await s.connection.answerQuestion!(
      '/repo',
      [{ type: 'text', text: 'Hi' }],
      () => {},
      new AbortController().signal,
    )
    expect(s.sdk.last.options).toMatchObject({ persistSession: false, settingSources: [] })
    expect(s.sdk.last.flagSettings).toEqual(expectedFlags)
  })

  it('supports small, follow, and pinned custom gateway models in hidden titles sessions', async () => {
    const s = await setup()
    const userSettings = {
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'gateway-secret' },
      model: 'auto/claude-sonnet-4-6',
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [
          { model: 'auto/claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
          { model: 'auto/deepseek-v4.1-flash[1m]', label: 'DeepSeek V4.1 Flash' },
        ],
      },
      modelSettings: {
        'auto/deepseek-v4.1-flash': { effortLevel: 'low' },
      },
      hooks: { Stop: [] },
      permissions: { allow: ['Bash'] },
      enabledPlugins: { tools: true },
    }
    // Mirror real Claude Code: empty settingSources resolves no user settings, and initialization
    // populates custom models from the forwarded flagSettings.modelPicker.
    s.sdk.resolveSettings = async (options) => {
      s.sdk.calls.push({
        method: 'resolveSettings',
        args: [options, process.env.CLAUDE_CONFIG_DIR],
      })
      return {
        effective: options.settingSources?.includes('user') ? userSettings : {},
        sources: [],
      }
    }
    const baseQuery = s.sdk.query.bind(s.sdk)
    s.sdk.query = (params) => {
      const query = baseQuery(params) as FakeQuery
      const baseInit = query.initializationResult.bind(query)
      query.initializationResult = async () => {
        const answer = await baseInit()
        const picker = query.flagSettings?.modelPicker as
          { options?: { model: string; label: string }[] } | undefined
        return {
          ...answer,
          models: picker?.options
            ? picker.options.map((entry) => ({
                value: entry.model,
                displayName: entry.label,
                description: '',
              }))
            : answer.models,
        }
      }
      return query
    }
    s.sdk.script = (query) => {
      query.running()
      query.emit(assistant(query, 'msg_1', [{ type: 'text', text: '{"0":"Gateway Title"}' }]))
      query.finish()
    }

    const runtime = { connection: s.connection }

    // 1. Auto small model picks the gateway flash model from forwarded modelPicker.
    const smallResult = await askSmallModelWithModel(runtime, {
      dir: '/repo',
      model: { small: true, model: 'auto/claude-sonnet-4-6' },
      prompt: 'Title this',
      name: 'small title',
      log: () => {},
    })
    expect(smallResult).toEqual({
      messages: ['{"0":"Gateway Title"}'],
      model: 'DeepSeek V4.1 Flash',
    })
    expect(s.sdk.last.calls.find((call) => call.method === 'setModel')?.args).toEqual([
      'auto/deepseek-v4.1-flash[1m]',
    ])

    // 2. Follow session keeps the active session's gateway model.
    const followResult = await askSmallModelWithModel(runtime, {
      dir: '/repo',
      model: { small: false, model: 'auto/claude-sonnet-4-6' },
      prompt: 'Title this',
      name: 'follow title',
      log: () => {},
    })
    expect(followResult).toEqual({
      messages: ['{"0":"Gateway Title"}'],
      model: 'Claude Sonnet 4.6',
    })
    // Matches the forwarded default model, so no redundant setModel call is needed.
    expect(s.sdk.last.calls.find((call) => call.method === 'setModel')).toBeUndefined()

    const followOther = await askSmallModelWithModel(runtime, {
      dir: '/repo',
      model: { small: false, model: 'auto/claude-opus-4-6' },
      prompt: 'Title this',
      name: 'follow other title',
      log: () => {},
    })
    expect(followOther).toEqual({
      messages: ['{"0":"Gateway Title"}'],
      model: 'auto/claude-opus-4-6',
    })
    expect(s.sdk.last.calls.find((call) => call.method === 'setModel')?.args).toEqual([
      'auto/claude-opus-4-6',
    ])

    // 3. Pinned gateway model validates against setup.config choices and switches cleanly.
    const pinnedResult = await askSmallModelWithModel(runtime, {
      dir: '/repo',
      model: { small: false, model: 'auto/deepseek-v4.1-flash[1m]', pinned: true },
      prompt: 'Title this',
      name: 'pinned title',
      log: () => {},
    })
    expect(pinnedResult).toEqual({
      messages: ['{"0":"Gateway Title"}'],
      model: 'DeepSeek V4.1 Flash',
    })
    expect(s.sdk.last.calls.find((call) => call.method === 'setModel')?.args).toEqual([
      'auto/deepseek-v4.1-flash[1m]',
    ])
  })

  it('collects the text of a hidden turn', async () => {
    const s = await setup()
    const { sessionId } = await s.connection.newSession('/repo', { hidden: 'titles' })
    expect(await s.connection.collect(sessionId, 'Title these')).toEqual(['Done.'])
  })

  it('collects a multimodal hidden turn with image PromptBlocks', async () => {
    const s = await setup()
    const { sessionId } = await s.connection.newSession('/repo', { hidden: 'side' })
    expect(
      await s.connection.collect(sessionId, [
        { type: 'text', text: 'Inspect this' },
        { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
      ]),
    ).toEqual(['Done.'])
    expect(s.sdk.last.inputs[0]?.message.content).toEqual([
      { type: 'text', text: 'Inspect this' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
    ])
  })

  it("answers a page's question in a session with no tool, server, setting or history", async () => {
    const s = await setup()
    s.sdk.script = (query) => {
      query.running()
      query.emit(
        stream(query, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Do' } }),
        stream(query, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ne.' } }),
        assistant(query, 'msg_1', [{ type: 'text', text: 'Done.' }]),
      )
      query.finish()
    }
    const texts: string[] = []
    const answer = await s.connection.answerQuestion!(
      '/repo',
      [{ type: 'text', text: 'Hi' }],
      (text) => texts.push(text),
      new AbortController().signal,
    )
    expect(answer).toBe('Done.')
    expect(texts).toEqual(['Do', 'ne.'])
    const query = s.sdk.last
    expect(query.options).toMatchObject({
      tools: [],
      strictMcpConfig: true,
      settingSources: [],
      persistSession: false,
    })
    expect(query.flagSettings).toEqual({ disableAllHooks: true })
    expect(query.options.mcpServers).toBeUndefined()
    expect(query.closed).toBe(true)
  })

  it("signs a page's question in as the user's Claude Code does, with nothing else of theirs", async () => {
    const s = await setup()
    s.sdk.settings = {
      env: { ANTHROPIC_BASE_URL: 'https://example.com', ANTHROPIC_AUTH_TOKEN: 'token' },
      apiKeyHelper: '/usr/local/bin/key',
      hooks: { Stop: [] },
      permissions: { allow: ['Bash'] },
      enabledPlugins: { tools: true },
    }
    s.sdk.script = (query) => {
      query.running()
      query.emit(assistant(query, 'msg_1', [{ type: 'text', text: 'Done.' }]))
      query.finish()
    }
    await s.connection.answerQuestion!(
      '/repo',
      [{ type: 'text', text: 'Hi' }],
      () => {},
      new AbortController().signal,
    )
    const query = s.sdk.last
    expect(query.options.settingSources).toEqual([])
    expect(query.flagSettings).toEqual({
      disableAllHooks: true,
      env: { ANTHROPIC_BASE_URL: 'https://example.com', ANTHROPIC_AUTH_TOKEN: 'token' },
      apiKeyHelper: '/usr/local/bin/key',
    })
  })

  it('applies model, effort and fast overrides in answerQuestion before sending the prompt', async () => {
    const s = await setup()
    s.sdk.init.models = [
      {
        value: 'default',
        displayName: 'Default',
        description: 'Opus 4.7',
        resolvedModel: 'claude-opus-4-7',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'max'],
        supportsFastMode: true,
      },
      {
        value: 'sonnet',
        displayName: 'Sonnet 4.6',
        description: 'Sonnet',
        resolvedModel: 'claude-sonnet-4-6',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high'],
        supportsFastMode: true,
      },
    ]
    s.sdk.script = (query) => {
      query.running()
      query.emit(assistant(query, 'msg_1', [{ type: 'text', text: 'Overridden.' }]))
      query.finish()
    }
    const answer = await s.connection.answerQuestion!(
      '/repo',
      [{ type: 'text', text: 'Hi' }],
      () => {},
      new AbortController().signal,
      { model: 'sonnet', effort: 'low', fast: true },
    )
    expect(answer).toBe('Overridden.')
    const query = s.sdk.last
    expect(query.calls).toContainEqual({ method: 'setModel', args: ['sonnet'] })
    expect(query.calls).toContainEqual({
      method: 'applyFlagSettings',
      args: [{ effortLevel: 'low', ultracode: false }],
    })
    expect(query.calls).toContainEqual({
      method: 'applyFlagSettings',
      args: [{ fastMode: true, ultracode: false }],
    })
  })

  it('reads the SDK history with the agent configuration folder', async () => {
    const s = await setup({ CLAUDE_CONFIG_DIR: '/home/ada/.claude-work' })
    const before = process.env.CLAUDE_CONFIG_DIR
    await s.connection.loadSession('none', '/repo').catch(() => {})
    expect(s.sdk.calls.find((call) => call.method === 'getSessionMessages')?.args[2]).toBe(
      '/home/ada/.claude-work',
    )
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(before)
  })

  it('lists and deletes sessions in the project folder', async () => {
    const s = await setup()
    s.sdk.infos.set('a', { sessionId: 'a', summary: 'First prompt', lastModified: 5, cwd: '/repo' })
    s.sdk.infos.set('b', { sessionId: 'b', summary: 'x', customTitle: 'Named', lastModified: 6 })
    expect(await s.connection.listSessions('/repo', null)).toEqual({
      sessions: [
        {
          sessionId: 'a',
          title: 'First prompt',
          updatedAt: new Date(5).toISOString(),
          cwd: '/repo',
        },
        { sessionId: 'b', title: 'Named', updatedAt: new Date(6).toISOString(), cwd: '/repo' },
      ],
      nextCursor: null,
    })
    await s.connection.deleteSession('a')
    expect(s.sdk.calls.find((call) => call.method === 'deleteSession')?.args[0]).toBe('a')
  })

  it('reports the uuid of each prompt, which the transcript keeps', async () => {
    const s = await setup()
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, new Target())
    const refs: string[] = []
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }], (ref) => refs.push(ref))
    expect(refs).toEqual([s.sdk.last.inputs[0]!.uuid])
  })

  it('cuts a session for an edit with a fork that ends before the prompt', async () => {
    const config = await mkdtemp(path.join(os.tmpdir(), 'kettu-claude-rewind-'))
    dirs.push(config)
    const s = await setup({ CLAUDE_CONFIG_DIR: config })
    const folder = path.join(config, 'projects', '-repo')
    await mkdir(folder, { recursive: true })
    const lines = (records: unknown[]) => records.map((r) => JSON.stringify(r)).join('\n')
    const said = (uuid: string, parentUuid: string | null, text: string) => ({
      type: 'user',
      uuid,
      parentUuid,
      message: { role: 'user', content: [{ type: 'text', text }] },
    })
    const done = (uuid: string, parentUuid: string) => ({
      type: 'assistant',
      uuid,
      parentUuid,
      message: { content: [{ type: 'text', text: 'Done.' }] },
    })
    await writeFile(
      path.join(folder, 's1.jsonl'),
      lines([said('u1', null, 'One'), done('a1', 'u1'), said('u2', 'a1', 'Two')]),
    )
    await writeFile(
      path.join(folder, 'fork-of-s1.jsonl'),
      lines([
        { ...said('f1', null, 'One'), forkedFrom: { sessionId: 's1', messageUuid: 'u1' } },
        { ...done('f2', 'f1'), forkedFrom: { sessionId: 's1', messageUuid: 'a1' } },
      ]),
    )
    const point = { ref: 'u2', text: 'Two', occurrence: 1 }
    expect(await s.connection.rewindSession!('s1', '/repo', point, 'Docs')).toEqual({
      sessionId: 'fork-of-s1',
      refs: { u1: 'f1', a1: 'f2' },
    })
    expect(s.sdk.calls.find((call) => call.method === 'forkSession')?.args).toEqual([
      's1',
      { dir: '/repo', upToMessageId: 'a1', title: 'Docs' },
    ])
    // Nothing came before the first prompt: the host starts a session of its own.
    const first = { ref: 'u1', text: 'One', occurrence: 1 }
    expect(await s.connection.rewindSession!('s1', '/repo', first, null)).toEqual({ sessionId: '' })
    expect(s.sdk.calls.filter((call) => call.method === 'forkSession')).toHaveLength(1)
    const missing = { ref: null, text: 'Three', occurrence: 1 }
    await expect(s.connection.rewindSession!('s1', '/repo', missing, null)).rejects.toBeInstanceOf(
      RewindPointMissingError,
    )
    await expect(
      s.connection.rewindSession!('no-transcript-yet', '/repo', missing, null),
    ).rejects.toBeInstanceOf(RewindPointMissingError)

    // A second fork chains earlier forkedFrom ids through so stale refs still remap cleanly.
    await writeFile(
      path.join(folder, 'fork-of-s1.jsonl'),
      lines([
        { ...said('f1', null, 'One'), forkedFrom: { sessionId: 's1', messageUuid: 'u1' } },
        { ...done('f2', 'f1'), forkedFrom: { sessionId: 's1', messageUuid: 'a1' } },
        said('f3', 'f2', 'Two v2'),
      ]),
    )
    await writeFile(
      path.join(folder, 'fork-of-fork-of-s1.jsonl'),
      lines([
        { ...said('g1', null, 'One'), forkedFrom: { sessionId: 'fork-of-s1', messageUuid: 'f1' } },
        { ...done('g2', 'g1'), forkedFrom: { sessionId: 'fork-of-s1', messageUuid: 'f2' } },
      ]),
    )
    expect(
      await s.connection.rewindSession!(
        'fork-of-s1',
        '/repo',
        { ref: 'f3', text: 'Two v2', occurrence: 1 },
        null,
      ),
    ).toEqual({
      sessionId: 'fork-of-fork-of-s1',
      refs: { f1: 'g1', f2: 'g2', u1: 'g1', a1: 'g2' },
    })
  })

  it('returns forked prompt ref mappings from forkSession when transcripts exist', async () => {
    const config = await mkdtemp(path.join(os.tmpdir(), 'kettu-claude-fork-refs-'))
    dirs.push(config)
    const s = await setup({ CLAUDE_CONFIG_DIR: config })
    const folder = path.join(config, 'projects', '-repo')
    await mkdir(folder, { recursive: true })
    const lines = (records: unknown[]) => records.map((r) => JSON.stringify(r)).join('\n')
    await writeFile(
      path.join(folder, 's1.jsonl'),
      lines([
        {
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          message: { role: 'user', content: [{ type: 'text', text: 'One' }] },
        },
        {
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          message: { content: [{ type: 'text', text: 'Done.' }] },
        },
      ]),
    )
    await writeFile(
      path.join(folder, 'fork-of-s1.jsonl'),
      lines([
        {
          type: 'user',
          uuid: 'f1',
          parentUuid: null,
          forkedFrom: { sessionId: 's1', messageUuid: 'u1' },
          message: { role: 'user', content: [{ type: 'text', text: 'One' }] },
        },
        {
          type: 'assistant',
          uuid: 'f2',
          parentUuid: 'f1',
          forkedFrom: { sessionId: 's1', messageUuid: 'a1' },
          message: { content: [{ type: 'text', text: 'Done.' }] },
        },
      ]),
    )
    const forked = await s.connection.forkSession('s1', '/repo')
    expect(forked.sessionId).toBe('fork-of-s1')
    expect(forked.refs).toEqual({ u1: 'f1', a1: 'f2' })
  })

  it('resolves multi-level fork ancestor refs and image-only prompts during rewindSession', async () => {
    const config = await mkdtemp(path.join(os.tmpdir(), 'kettu-claude-fork-img-'))
    dirs.push(config)
    const s = await setup({ CLAUDE_CONFIG_DIR: config })
    const folder = path.join(config, 'projects', '-repo')
    await mkdir(folder, { recursive: true })
    const lines = (records: unknown[]) => records.map((r) => JSON.stringify(r)).join('\n')
    const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } }

    // 三级链 s0 -> s1 -> s2，其中 s2 携带指向 s1 的 forkedFrom，但点位仍持有 s0 的旧 uuid。
    await writeFile(
      path.join(folder, 's0.jsonl'),
      lines([
        { type: 'user', uuid: 'u1', parentUuid: null, message: { role: 'user', content: 'One' } },
        { type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { content: 'Done.' } },
        { type: 'user', uuid: 'u2', parentUuid: 'a1', message: { role: 'user', content: [img] } },
        { type: 'assistant', uuid: 'a2', parentUuid: 'u2', message: { content: 'Saw image.' } },
      ]),
    )
    await writeFile(
      path.join(folder, 's1.jsonl'),
      lines([
        {
          type: 'user',
          uuid: 'f1',
          parentUuid: null,
          forkedFrom: { sessionId: 's0', messageUuid: 'u1' },
          message: { role: 'user', content: 'One' },
        },
        {
          type: 'assistant',
          uuid: 'f2',
          parentUuid: 'f1',
          forkedFrom: { sessionId: 's0', messageUuid: 'a1' },
          message: { content: 'Done.' },
        },
        {
          type: 'user',
          uuid: 'f3',
          parentUuid: 'f2',
          forkedFrom: { sessionId: 's0', messageUuid: 'u2' },
          message: { role: 'user', content: [img] },
        },
        {
          type: 'assistant',
          uuid: 'f4',
          parentUuid: 'f3',
          forkedFrom: { sessionId: 's0', messageUuid: 'a2' },
          message: { content: 'Saw image.' },
        },
      ]),
    )
    await writeFile(
      path.join(folder, 's2.jsonl'),
      lines([
        {
          type: 'user',
          uuid: 'g1',
          parentUuid: null,
          forkedFrom: { sessionId: 's1', messageUuid: 'f1' },
          message: { role: 'user', content: 'One' },
        },
        {
          type: 'assistant',
          uuid: 'g2',
          parentUuid: 'g1',
          forkedFrom: { sessionId: 's1', messageUuid: 'f2' },
          message: { content: 'Done.' },
        },
        {
          type: 'user',
          uuid: 'g3',
          parentUuid: 'g2',
          forkedFrom: { sessionId: 's1', messageUuid: 'f3' },
          message: { role: 'user', content: [img] },
        },
      ]),
    )
    await writeFile(
      path.join(folder, 'fork-of-s2.jsonl'),
      lines([
        {
          type: 'user',
          uuid: 'h1',
          parentUuid: null,
          forkedFrom: { sessionId: 's2', messageUuid: 'g1' },
          message: { role: 'user', content: 'One' },
        },
        {
          type: 'assistant',
          uuid: 'h2',
          parentUuid: 'h1',
          forkedFrom: { sessionId: 's2', messageUuid: 'g2' },
          message: { content: 'Done.' },
        },
      ]),
    )

    // 1) 通过祖先链解析 s0 的旧 uuid u2，精准切到 g2。
    const rewound = await s.connection.rewindSession!(
      's2',
      '/repo',
      { ref: 'u2', text: '', occurrence: 2 },
      null,
    )
    expect(rewound).toEqual({
      sessionId: 'fork-of-s2',
      refs: { g1: 'h1', g2: 'h2', f1: 'h1', f2: 'h2' },
    })
    expect(s.sdk.calls.at(-1)?.args).toEqual(['s2', { dir: '/repo', upToMessageId: 'g2' }])

    // 2) 当 fork 记录缺少 forkedFrom 且 ref 缺失时，纯图片消息也能按序号匹配并完成回退。
    await writeFile(
      path.join(folder, 's-no-meta.jsonl'),
      lines([
        { type: 'user', uuid: 'n1', parentUuid: null, message: { role: 'user', content: 'One' } },
        { type: 'assistant', uuid: 'n2', parentUuid: 'n1', message: { content: 'Done.' } },
        { type: 'user', uuid: 'n3', parentUuid: 'n2', message: { role: 'user', content: [img] } },
      ]),
    )
    await writeFile(
      path.join(folder, 'fork-of-s-no-meta.jsonl'),
      lines([
        { type: 'user', uuid: 'm1', parentUuid: null, message: { role: 'user', content: 'One' } },
        { type: 'assistant', uuid: 'm2', parentUuid: 'm1', message: { content: 'Done.' } },
      ]),
    )
    const rewoundNoMeta = await s.connection.rewindSession!(
      's-no-meta',
      '/repo',
      { ref: 'stale-u2', text: '', occurrence: 2 },
      null,
    )
    expect(rewoundNoMeta).toEqual({
      sessionId: 'fork-of-s-no-meta',
      refs: { n1: 'm1' },
    })
    expect(s.sdk.calls.at(-1)?.args).toEqual(['s-no-meta', { dir: '/repo', upToMessageId: 'n2' }])
  })

  it('copies a session under a new id without opening it', async () => {
    const s = await setup()
    expect(await s.connection.copySession!('t', '/repo')).toBe('fork-of-t')
    expect(s.sdk.calls.find((call) => call.method === 'forkSession')?.args).toEqual([
      't',
      { dir: '/repo' },
    ])
    expect(s.sdk.queries).toHaveLength(0)
  })

  it('streams transcripts line-by-line during rewindSession and forkSession past an injected line/string ceiling (#11314)', async () => {
    const config = await mkdtemp(path.join(os.tmpdir(), 'kettu-claude-stream-'))
    dirs.push(config)
    const maxLineBytes = 512
    const seenLineBytes: number[] = []
    const s = await setup({ CLAUDE_CONFIG_DIR: config }, undefined, undefined, {
      transcriptOptions: {
        highWaterMark: 48,
        maxLineBytes,
        onDecodedLine: (bytes) => seenLineBytes.push(bytes),
      },
    })
    const folder = path.join(config, 'projects', '-repo')
    await mkdir(folder, { recursive: true })
    const records: unknown[] = [
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        message: { role: 'user', content: [{ type: 'text', text: 'Turn 1 中文🚀' }] },
      },
      {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        message: { id: 'msg_mid_target', content: [{ type: 'text', text: 'Middle reply' }] },
      },
    ]
    let prev = 'a1'
    for (let i = 0; i < 30; i++) {
      const uid = `t_${i}`
      records.push({
        type: 'user',
        uuid: uid,
        parentUuid: prev,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: `call_${i}`, content: 'x'.repeat(200) }],
        },
      })
      prev = uid
    }
    records.push(
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb1',
        parentUuid: null,
        logicalParentUuid: prev,
      },
      {
        type: 'user',
        uuid: 'cs1',
        parentUuid: 'cb1',
        isCompactSummary: true,
        message: {
          role: 'user',
          content: 'This session is being continued from a previous conversation.',
        },
      },
      {
        type: 'user',
        uuid: 'u2',
        parentUuid: 'cs1',
        message: { role: 'user', content: [{ type: 'text', text: 'Turn 2 edit target' }] },
      },
      {
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'u2',
        message: { id: 'msg_last', content: [{ type: 'text', text: 'Final reply' }] },
      },
    )
    const serialized = records.map((r) => JSON.stringify(r)).join('\n')
    // Whole file is many times larger than maxLineBytes, proving no whole-file string is allocated.
    expect(Buffer.byteLength(serialized, 'utf8')).toBeGreaterThan(maxLineBytes * 10)
    await writeFile(path.join(folder, 'big.jsonl'), serialized)
    await writeFile(
      path.join(folder, 'fork-of-big.jsonl'),
      [
        {
          type: 'user',
          uuid: 'f1',
          parentUuid: null,
          forkedFrom: { sessionId: 'big', messageUuid: 'u1' },
          message: { role: 'user', content: [{ type: 'text', text: 'Turn 1 中文🚀' }] },
        },
        {
          type: 'assistant',
          uuid: 'f2',
          parentUuid: 'f1',
          forkedFrom: { sessionId: 'big', messageUuid: 'a1' },
          message: { id: 'msg_mid_target', content: [{ type: 'text', text: 'Middle reply' }] },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n'),
    )
    // SDK history omits pre-compaction turns so forkSession must find msg_mid_target via streaming transcript().
    s.sdk.history.set('big', [
      {
        type: 'assistant',
        uuid: 'a2',
        session_id: 'big',
        parent_tool_use_id: null,
        message: { id: 'msg_last', content: [{ type: 'text', text: 'Final reply' }] },
      },
    ])

    const forked = await s.connection.forkSession(
      'big',
      '/repo',
      {},
      { messageId: 'msg_mid_target', text: 'Middle reply', occurrence: 1 },
    )
    expect(forked.sessionId).toBe('fork-of-big')
    expect(s.sdk.calls.filter((call) => call.method === 'forkSession').at(-1)?.args).toEqual([
      'big',
      { dir: '/repo', upToMessageId: 'a1' },
    ])

    const rewound = await s.connection.rewindSession!(
      'big',
      '/repo',
      { ref: 'u2', text: 'Turn 2 edit target', occurrence: 1 },
      'Edited',
    )
    expect(rewound).toEqual({
      sessionId: 'fork-of-big',
      refs: { u1: 'f1', a1: 'f2' },
    })
    expect(s.sdk.calls.filter((call) => call.method === 'forkSession').at(-1)?.args).toEqual([
      'big',
      { dir: '/repo', upToMessageId: 'cs1', title: 'Edited' },
    ])
    expect(seenLineBytes.length).toBeGreaterThan(30)
    expect(Math.max(...seenLineBytes)).toBeLessThanOrEqual(maxLineBytes)
  })
})

describe('subagents', () => {
  it("shows a subagent as a session of its own, with its parent's prompt", async () => {
    const s = await setup()
    const parent = new Target()
    const child = new Target()
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, parent)
    let query!: FakeQuery
    s.sdk.script = (q) => {
      query = q
      q.running()
      q.emit(
        assistant(q, 'msg_1', [
          {
            type: 'tool_use',
            id: 'toolu_a',
            name: 'Agent',
            input: { description: 'Explore', prompt: 'Find it' },
          },
        ]),
        {
          type: 'system',
          subtype: 'task_started',
          task_id: 'task-1',
          tool_use_id: 'toolu_a',
          description: 'Explore',
          subagent_type: 'Explore',
          task_type: 'local_agent',
          prompt: 'Find it',
          session_id: q.sessionId,
        } as SdkMessage,
      )
    }
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    await settle()
    expect(parent.entries()).toEqual([])
    expect(parent.effects).toContainEqual({
      kind: 'subagent',
      sessionId: 'task-1',
      title: 'Explore',
      description: 'Explore',
      canCancel: true,
      state: { kind: 'running' },
    })
    s.connection.register('task-1', child)
    expect(s.connection.rootOf('task-1')).toBe(sessionId)
    expect(child.entries()).toMatchObject([
      {
        kind: 'session_message',
        id: 'sm:toolu_a',
        senderId: `kettu-${sessionId}`,
        content: [{ type: 'text', text: 'Find it' }],
      },
    ])
    query.emit(
      assistant(query, 'msg_c', [{ type: 'text', text: 'Found' }], {
        parent_tool_use_id: 'toolu_a',
        agent_id: 'task-1',
      }),
    )
    await settle()
    expect(child.entry('m:msg_c')).toMatchObject({ kind: 'agent', markdown: 'Found' })
    await s.connection.cancel('task-1')
    expect(query.calls).toContainEqual({ method: 'stopTask', args: ['task-1'] })
    query.emit({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'task-1',
      status: 'stopped',
      summary: 'Stopped',
      output_file: '',
      session_id: query.sessionId,
    } as SdkMessage)
    query.finish()
    await turn
    expect(parent.effects).toContainEqual(
      expect.objectContaining({
        kind: 'subagent',
        sessionId: 'task-1',
        state: expect.objectContaining({ kind: 'idle', stopReason: 'cancelled' }),
      }),
    )
  })

  it("fills a background subagent's session live and ends it once, as Claude Code runs it", async () => {
    const s = await setup()
    const parent = new Target()
    const child = new Target()
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, parent)
    const task = 'a3134506a8e2491e0'
    const inChild = { parent_tool_use_id: 'toolu_a', agent_id: task }
    s.sdk.script = (q) => {
      const system = (fields: Record<string, unknown>) =>
        ({ type: 'system', session_id: q.sessionId, ...fields }) as SdkMessage
      q.running()
      q.emit(
        assistant(q, 'msg_1', [
          {
            type: 'tool_use',
            id: 'toolu_a',
            name: 'Agent',
            input: {
              description: 'Count files',
              subagent_type: 'general-purpose',
              prompt: 'Run ls',
            },
          },
        ]),
        system({
          subtype: 'task_started',
          task_id: task,
          tool_use_id: 'toolu_a',
          description: 'Count files',
          subagent_type: 'general-purpose',
          is_backgrounded: true,
          task_type: 'local_agent',
          prompt: 'Run ls',
        }),
        {
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_a',
                content: [{ type: 'text', text: 'Async agent launched successfully.' }],
              },
            ],
          },
          parent_tool_use_id: null,
          tool_use_result: { isAsync: true, status: 'async_launched', agentId: task },
          session_id: q.sessionId,
        } as SdkMessage,
        assistant(q, 'msg_2', [{ type: 'text', text: 'The subagent is still running.' }]),
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: '',
          stop_reason: 'end_turn',
          total_cost_usd: 0.004,
          usage: { input_tokens: 10, output_tokens: 5 },
          modelUsage: {},
          session_id: q.sessionId,
        } as SdkMessage,
      )
    }
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'count' }])
    await settle()
    s.connection.register(task, child)
    const query = s.sdk.last
    query.emit(
      assistant(
        query,
        'msg_c1',
        [{ type: 'tool_use', id: 'toolu_ls', name: 'Bash', input: { command: 'ls' } }],
        inChild,
      ),
      {
        type: 'system',
        subtype: 'task_progress',
        task_id: task,
        tool_use_id: 'toolu_a',
        description: 'Running ls',
        usage: { total_tokens: 12463, tool_uses: 1, duration_ms: 1723 },
        session_id: query.sessionId,
      } as SdkMessage,
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_ls', content: 'notes.txt' }],
        },
        ...inChild,
        session_id: query.sessionId,
      } as SdkMessage,
      assistant(query, 'msg_c2', [{ type: 'text', text: '1' }], inChild),
      {
        type: 'system',
        subtype: 'task_updated',
        task_id: task,
        patch: { status: 'completed', end_time: 2 },
        session_id: query.sessionId,
      } as SdkMessage,
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: task,
        tool_use_id: 'toolu_a',
        status: 'completed',
        summary: '1',
        output_file: '',
        usage: { total_tokens: 14370, tool_uses: 1, duration_ms: 2600 },
        session_id: query.sessionId,
      } as SdkMessage,
      assistant(query, 'msg_3', [{ type: 'text', text: 'The subagent reports 1.' }]),
    )
    query.finish()
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(parent.entries().map((entry) => [entry.kind, entry.id])).toEqual([
      ['agent', 'm:msg_2'],
      ['agent', 'm:msg_3'],
    ])
    expect(child.entries()).toMatchObject([
      { kind: 'session_message', id: 'sm:toolu_a', content: [{ type: 'text', text: 'Run ls' }] },
      { kind: 'tool', id: 't:toolu_ls', title: 'ls', status: 'completed' },
      { kind: 'agent', id: 'm:msg_c2', markdown: '1' },
    ])
    const states = parent.effects.flatMap((effect) =>
      effect.kind === 'subagent' && effect.sessionId === task ? [effect.state] : [],
    )
    expect(states).toEqual([
      { kind: 'running' },
      { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null },
    ])
  })

  it('says a subagent waits while its permission is open, and runs on once answered', async () => {
    const s = await setup()
    const parent = new Target()
    const child = new Target()
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, parent)
    s.sdk.script = (q) => {
      q.running()
      q.emit({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-1',
        tool_use_id: 'toolu_a',
        description: 'Look',
        subagent_type: 'Explore',
        task_type: 'local_agent',
        session_id: q.sessionId,
      } as SdkMessage)
    }
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    await settle()
    s.connection.register('task-1', child)
    const asking = s.sdk.last.options.canUseTool!(
      'Bash',
      { command: 'rm -rf build' },
      { signal: new AbortController().signal, toolUseID: 'toolu_rm', agentID: 'task-1' },
    )
    await settle()
    const state = () =>
      parent.effects.filter((effect) => effect.kind === 'subagent').map((effect) => effect.state)
    expect(state()).toEqual([{ kind: 'running' }, { kind: 'requires_action' }])
    expect(child.asked).toHaveLength(1)
    child.asked[0]!.answer({ optionId: 'allow-once' })
    await expect(asking).resolves.toMatchObject({ behavior: 'allow' })
    expect(state()).toEqual([{ kind: 'running' }, { kind: 'requires_action' }, { kind: 'running' }])
    s.sdk.last.finish()
    await turn
  })

  it('routes a subagent AskUserQuestion result back to the subagent so its row completes', async () => {
    const s = await setup()
    const parent = new Target()
    const child = new Target()
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, parent)
    s.sdk.script = (q) => {
      q.running()
      q.emit({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-1',
        tool_use_id: 'toolu_a',
        description: 'Investigate',
        subagent_type: 'Explore',
        task_type: 'local_agent',
        session_id: q.sessionId,
      } as SdkMessage)
    }
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    await settle()
    s.connection.register('task-1', child)
    const questionInput = {
      questions: [
        {
          question: 'Output format?',
          header: 'Format',
          multiSelect: false,
          options: [
            { label: 'JSON', description: 'Machine readable' },
            { label: 'Text', description: 'Human readable' },
          ],
        },
      ],
    }
    const asking = s.sdk.last.options.canUseTool!('AskUserQuestion', questionInput, {
      signal: new AbortController().signal,
      toolUseID: 'toolu_q',
      agentID: 'task-1',
    })
    await settle()
    expect(parent.asked).toEqual([])
    expect(parent.entry('t:toolu_q')).toBeUndefined()
    expect(child.asked).toHaveLength(1)
    child.asked[0]!.answer({ answers: [{ question: 0, choices: [0] }] })
    await expect(asking).resolves.toEqual({
      behavior: 'allow',
      updatedInput: { ...questionInput, answers: { 'Output format?': 'JSON' } },
      toolUseID: 'toolu_q',
    })
    expect(child.entry('t:toolu_q')).toMatchObject({ status: 'in_progress' })

    // Deliver the tool result and end the subagent; completion must land on the child row.
    s.sdk.last.emit(
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_q', content: 'JSON' }],
        },
        parent_tool_use_id: 'toolu_a',
        agent_id: 'task-1',
        session_id: s.sdk.last.sessionId,
      } as SdkMessage,
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task-1',
        tool_use_id: 'toolu_a',
        status: 'completed',
        summary: 'Done',
        output_file: '',
        session_id: s.sdk.last.sessionId,
      } as SdkMessage,
    )
    await settle()
    expect(parent.entry('t:toolu_q')).toBeUndefined()
    expect(parent.effects.filter((effect) => effect.kind === 'tool')).toEqual([])
    expect(child.entry('t:toolu_q')).toMatchObject({ status: 'completed' })
    expect(child.effects).toContainEqual(
      expect.objectContaining({
        kind: 'tool',
        phase: 'ended',
        toolCallId: 'toolu_q',
        entryId: 't:toolu_q',
      }),
    )
    s.sdk.last.finish()
    await turn
  })

  it('ends the subagents a stopped query leaves running', async () => {
    const s = await setup()
    const parent = new Target()
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, parent)
    s.sdk.script = (q) => {
      q.running()
      q.emit({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-1',
        tool_use_id: 'toolu_a',
        description: 'Look',
        task_type: 'local_agent',
        subagent_type: 'Explore',
        session_id: q.sessionId,
      } as SdkMessage)
      q.finish()
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    await s.connection.closeSession(sessionId)
    expect(parent.effects.filter((effect) => effect.kind === 'subagent').at(-1)).toEqual({
      kind: 'subagent',
      sessionId: 'task-1',
      state: { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null },
    })
  })

  it('reports the worktree Claude Code kept for a subagent that changed files', async () => {
    const s = await setup()
    const parent = new Target()
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, parent)
    s.sdk.script = (q) => {
      q.running()
      q.emit(
        assistant(q, 'msg_1', [
          {
            type: 'tool_use',
            id: 'toolu_w',
            name: 'Agent',
            input: { description: 'Fix it', prompt: 'Fix it', isolation: 'worktree' },
          },
        ]),
        {
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_w', content: 'Fixed.' }],
          },
          parent_tool_use_id: null,
          tool_use_result: {
            status: 'completed',
            agentId: 'agent-w',
            worktreePath: '/repo/.claude/worktrees/agent-w',
            worktreeBranch: 'worktree-agent-w',
          },
          session_id: q.sessionId,
        } as SdkMessage,
      )
      q.finish()
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    expect(parent.effects).toContainEqual(
      expect.objectContaining({
        kind: 'subagent',
        sessionId: 'agent-w',
        worktree: { path: '/repo/.claude/worktrees/agent-w', branch: 'worktree-agent-w' },
      }),
    )
  })

  it("replays a subagent's history into its session", async () => {
    const s = await setup()
    s.sdk.history.set('h2', [
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 'h2',
        parent_tool_use_id: null,
        message: {
          id: 'msg_1',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_s',
              name: 'Agent',
              input: { description: 'Look', prompt: 'Look around' },
            },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u1',
        session_id: 'h2',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_s',
              content: 'Report\nagentId: agent-9 (use SendMessage)',
            },
          ],
        },
      },
    ])
    s.sdk.subagentHistory.set('agent-9', [
      {
        type: 'user',
        uuid: 's1',
        session_id: 'h2',
        parent_tool_use_id: null,
        message: { role: 'user', content: 'Look around' },
      },
      {
        type: 'assistant',
        uuid: 's2',
        session_id: 'h2',
        parent_tool_use_id: null,
        message: { id: 'msg_s', content: [{ type: 'text', text: 'Seen' }] },
      },
    ])
    const parent = new Target()
    const child = new Target()
    parent.replaying = true
    child.replaying = true
    s.connection.register('h2', parent)
    s.connection.register('agent-9', child)
    await s.connection.loadSession('h2', '/repo')
    expect(parent.entries()).toEqual([])
    expect(parent.effects).toContainEqual(
      expect.objectContaining({ kind: 'subagent', sessionId: 'agent-9', title: 'Look' }),
    )
    expect(child.entries()).toMatchObject([
      { kind: 'session_message', id: 'sm:toolu_s', senderId: 'kettu-h2' },
      { kind: 'agent', id: 'm:msg_s', markdown: 'Seen' },
    ])
  })

  /** Starts a subagent on each of `models` from one turn, its session registered as `task-<n>`. */
  async function subagentsOn(s: Awaited<ReturnType<typeof setup>>, models: string[]) {
    const parent = new Target()
    const children = models.map(() => new Target())
    for (const child of children) {
      child.thread = threadFromSnapshot({
        session: {
          ...baseSession,
          origin: 'subagent',
          subagent: { description: null, canCancel: true, stateKnown: true, stopReason: null },
        },
        entries: [],
        seq: 0,
      })
    }
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, parent)
    children.forEach((child, i) => s.connection.register(`task-${i + 1}`, child))
    let query!: FakeQuery
    s.sdk.script = (q) => {
      query = q
      q.running()
      models.forEach((model, i) => {
        const n = i + 1
        q.emit(
          assistant(q, `msg_${n}`, [
            {
              type: 'tool_use',
              id: `toolu_${n}`,
              name: 'Agent',
              input: { description: `Look ${n}`, prompt: 'Find it', model },
            },
          ]),
          {
            type: 'system',
            subtype: 'task_started',
            task_id: `task-${n}`,
            tool_use_id: `toolu_${n}`,
            description: `Look ${n}`,
            subagent_type: 'general-purpose',
            task_type: 'local_agent',
            prompt: 'Find it',
            session_id: q.sessionId,
          } as SdkMessage,
          {
            type: 'assistant',
            message: {
              id: `msg_c${n}`,
              model,
              content: [{ type: 'text', text: 'Found' }],
              usage: {
                input_tokens: 2,
                cache_read_input_tokens: 8_000,
                cache_creation_input_tokens: 2_000 * n,
                output_tokens: 10,
              },
            },
            parent_tool_use_id: `toolu_${n}`,
            agent_id: `task-${n}`,
            uuid: `uuid-c${n}`,
            session_id: q.sessionId,
          } as SdkMessage,
        )
      })
    }
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    await settle()
    return { parent, children, query: () => query, turn }
  }

  it("separates a subagent's model max context window from its model-specific autoCompactWindow", async () => {
    const s = await setup()
    s.sdk.settings = {
      autoCompactWindow: 500_000,
      modelSettings: { 'claude-haiku-5-5': { autoCompactWindow: 150_000 } },
    }
    const { children, query, turn } = await subagentsOn(s, [
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
    ])
    // Neither window is known, nor guessed, before a result reports it.
    expect(children[0]!.thread.session.usage).toMatchObject({ used: 10_012, size: 0 })
    expect(children[0]!.thread.session.usage?.autoCompactWindow).toBeUndefined()
    expect(children[1]!.thread.session.usage).toMatchObject({ used: 12_012, size: 0 })
    query().finish({
      modelUsage: {
        'claude-sonnet-5-5': { contextWindow: 1_000_000 },
        'claude-haiku-5-5': { contextWindow: 150_000 },
      } as never,
    })
    await turn
    await settle()
    expect(children[0]!.thread.session.usage).toMatchObject({
      used: 10_012,
      size: 1_000_000,
      autoCompactWindow: 500_000,
    })
    expect(children[1]!.thread.session.usage).toMatchObject({
      used: 12_012,
      size: 200_000,
      autoCompactWindow: 150_000,
    })
  })

  it("names the model each subagent ran on, apart from its parent's model", async () => {
    const s = await setup()
    const { parent, children, query, turn } = await subagentsOn(s, [
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
    ])
    expect(children[0]!.thread.session.subagent).toMatchObject({ model: 'claude-sonnet-5-5' })
    expect(children[1]!.thread.session.subagent).toMatchObject({ model: 'claude-haiku-5-5' })
    expect(parent.thread.session.subagent).toBeNull()
    // Claude Code's own messages name no model.
    query().emit(
      assistant(query(), 'msg_x', [{ type: 'text', text: 'Stopped' }], {
        message: { id: 'msg_x', model: '<synthetic>', content: [] },
        parent_tool_use_id: 'toolu_1',
        agent_id: 'task-1',
      }),
    )
    await settle()
    expect(children[0]!.thread.session.subagent).toMatchObject({ model: 'claude-sonnet-5-5' })
    query().finish()
    await turn
  })

  it("omits a wider autoCompactWindow on a subagent's smaller model window once Claude Code reports it", async () => {
    const s = await setup()
    s.sdk.settings = { autoCompactWindow: 500_000 }
    const { children, query, turn } = await subagentsOn(s, ['claude-haiku-5-5', 'claude-opus-5'])
    expect(children[0]!.thread.session.usage).toMatchObject({ size: 0 })
    expect(children[0]!.thread.session.usage?.autoCompactWindow).toBeUndefined()
    query().finish({
      modelUsage: {
        'claude-opus-5': { contextWindow: 1_000_000 },
        'claude-haiku-5-5': { contextWindow: 200_000 },
      } as never,
    })
    await turn
    await settle()
    expect(children[0]!.thread.session.usage).toMatchObject({ used: 10_012, size: 200_000 })
    expect(children[0]!.thread.session.usage?.autoCompactWindow).toBeUndefined()
    expect(children[1]!.thread.session.usage).toMatchObject({
      used: 12_012,
      size: 1_000_000,
      autoCompactWindow: 500_000,
    })
  })
})

describe('background tasks', () => {
  const system = (query: FakeQuery, fields: Record<string, unknown>): SdkMessage =>
    ({ type: 'system', session_id: query.sessionId, ...fields }) as SdkMessage
  const lists = (target: Target) =>
    target.effects.flatMap((effect) => (effect.kind === 'tasks' ? [effect.tasks] : []))

  async function open() {
    const s = await setup()
    const target = new Target()
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, target)
    s.sdk.script = (q) => q.running()
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    await settle()
    return { s, target, sessionId, query: s.sdk.last, turn }
  }

  it('lists a command from its first report to its end, once', async () => {
    const { target, query, turn } = await open()
    query.emit(
      assistant(query, 'msg_b', [
        {
          type: 'tool_use',
          id: 'toolu_b',
          name: 'Bash',
          input: { command: 'sleep 12', run_in_background: true },
        },
      ]),
      // Claude Code reports a background command before it announces it.
      system(query, {
        subtype: 'background_tasks_changed',
        tasks: [
          {
            task_id: 'b1',
            run_id: 'r1',
            task_type: 'local_bash',
            description: 'Sleep for 12 seconds in background',
          },
        ],
      }),
      system(query, {
        subtype: 'task_started',
        task_id: 'b1',
        run_id: 'r1',
        tool_use_id: 'toolu_b',
        description: 'Sleep for 12 seconds in background',
        is_backgrounded: true,
        task_type: 'local_bash',
      }),
    )
    await settle()
    // Its announcement names the call, which adds the command to the entry the report made.
    expect(lists(target)).toMatchObject([
      [{ id: 'b1', kind: 'shell', status: 'running', endedAt: null, summary: null }],
      [{ id: 'b1', command: 'sleep 12' }],
    ])
    expect(lists(target)[0]![0]).not.toHaveProperty('command')
    const started = lists(target)[0]![0]!.startedAt
    query.emit(
      system(query, {
        subtype: 'task_updated',
        task_id: 'b1',
        patch: { status: 'completed', end_time: started + 10_000 },
      }),
      system(query, {
        subtype: 'task_notification',
        task_id: 'b1',
        tool_use_id: 'toolu_b',
        status: 'completed',
        summary: 'Background command "Sleep" completed (exit code 0)',
        output_file: '',
      }),
      system(query, { subtype: 'background_tasks_changed', tasks: [] }),
    )
    await settle()
    expect(lists(target)).toHaveLength(4)
    expect(lists(target).at(-1)).toEqual([
      {
        id: 'b1',
        kind: 'shell',
        title: 'Sleep for 12 seconds in background',
        command: 'sleep 12',
        status: 'completed',
        startedAt: started,
        endedAt: started + 10_000,
        summary: 'Background command "Sleep" completed (exit code 0)',
        stopCapability: 'native',
        outputReadable: true,
      },
    ])
    query.finish()
    await turn
  })

  it('leaves out subagents, ambient tasks and commands that still block their call', async () => {
    const { target, query, turn } = await open()
    query.emit(
      system(query, {
        subtype: 'task_started',
        task_id: 'agent-1',
        description: 'Explore',
        subagent_type: 'Explore',
        task_type: 'local_agent',
      }),
      system(query, {
        subtype: 'task_started',
        task_id: 'ambient-1',
        description: 'Watch',
        task_type: 'local_bash',
        ambient: true,
      }),
      system(query, {
        subtype: 'task_started',
        task_id: 'fg-1',
        description: 'Build',
        task_type: 'local_bash',
        is_backgrounded: false,
      }),
      system(query, {
        subtype: 'background_tasks_changed',
        tasks: [
          { task_id: 'agent-1', task_type: 'local_agent', subagent_type: 'Explore' },
          { task_id: 'ambient-1', task_type: 'local_bash', ambient: true },
        ],
      }),
    )
    await settle()
    expect(lists(target)).toEqual([])
    // The foreground command is backgrounded, as with Ctrl+B, and joins the list.
    query.emit(
      system(query, {
        subtype: 'task_updated',
        task_id: 'fg-1',
        patch: { is_backgrounded: true },
      }),
    )
    await settle()
    expect(lists(target)).toMatchObject([[{ id: 'fg-1', title: 'Build', status: 'running' }]])
    // A foreground command that ends first is never listed.
    query.emit(
      system(query, {
        subtype: 'task_started',
        task_id: 'fg-2',
        description: 'Quick',
        task_type: 'local_bash',
        is_backgrounded: false,
      }),
      system(query, {
        subtype: 'task_notification',
        task_id: 'fg-2',
        status: 'completed',
        summary: 'done',
        output_file: '',
      }),
    )
    await settle()
    expect(lists(target)).toHaveLength(1)
    query.finish()
    await turn
  })

  it('reconciles with the set Claude Code reports', async () => {
    const { target, query, turn } = await open()
    query.emit(
      system(query, {
        subtype: 'task_started',
        task_id: 'm1',
        description: 'Watch the logs',
        task_type: 'monitor_mcp',
      }),
      system(query, {
        subtype: 'background_tasks_changed',
        tasks: [
          { task_id: 'm1', task_type: 'monitor_mcp', description: 'Watch the logs' },
          { task_id: 'w1', task_type: 'local_workflow', description: 'Release' },
        ],
      }),
    )
    await settle()
    expect(lists(target).at(-1)).toMatchObject([
      { id: 'm1', kind: 'monitor', status: 'running', outputReadable: true },
      // Claude Code refuses to give a workflow's output (#10507); stopping one still works.
      {
        id: 'w1',
        kind: 'workflow',
        status: 'running',
        outputReadable: false,
        stopCapability: 'native',
      },
    ])
    // A task that left the set without a notification has ended.
    query.emit(
      system(query, {
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 'w1', task_type: 'local_workflow', description: 'Release' }],
      }),
    )
    await settle()
    expect(lists(target).at(-1)).toMatchObject([
      { id: 'm1', status: 'completed', summary: null },
      { id: 'w1', status: 'running' },
    ])
    expect(lists(target).at(-1)![0]!.endedAt).not.toBeNull()
    query.finish()
    await turn
  })

  it('corrects a list-inferred completed status when a late failure or stop report arrives', async () => {
    const { target, query, turn } = await open()
    query.emit(
      system(query, {
        subtype: 'background_tasks_changed',
        tasks: [
          { task_id: 'b-fail', task_type: 'local_bash', description: 'Run build' },
          { task_id: 'b-stop', task_type: 'local_bash', description: 'Watch logs' },
          { task_id: 'b-kill', task_type: 'local_bash', description: 'Dev server' },
        ],
      }),
    )
    await settle()
    const started = lists(target).at(-1)![2]!.startedAt
    const runsBeforeEnd = runs(target).length

    // All three disappear from the live list before their explicit terminal reports arrive.
    query.emit(system(query, { subtype: 'background_tasks_changed', tasks: [] }))
    await settle()
    expect(lists(target).at(-1)).toMatchObject([
      { id: 'b-fail', status: 'completed', summary: null },
      { id: 'b-stop', status: 'completed', summary: null },
      { id: 'b-kill', status: 'completed', summary: null },
    ])
    expect(runs(target).slice(runsBeforeEnd)).toEqual([{ running: false, listed: true }])

    // Late explicit reports correct inferred statuses and timing without duplicating task-end work.
    query.emit(
      system(query, {
        subtype: 'task_notification',
        task_id: 'b-fail',
        status: 'failed',
        summary: 'Build failed (exit code 1)',
        output_file: '',
      }),
      system(query, {
        subtype: 'task_notification',
        task_id: 'b-stop',
        status: 'stopped',
        summary: 'Stopped by user',
        output_file: '',
      }),
      system(query, {
        subtype: 'task_updated',
        task_id: 'b-kill',
        patch: { status: 'killed', end_time: started + 4_000 },
      }),
    )
    await settle()
    expect(lists(target).at(-1)).toMatchObject([
      { id: 'b-fail', status: 'failed', summary: 'Build failed (exit code 1)' },
      { id: 'b-stop', status: 'stopped', summary: 'Stopped by user' },
      { id: 'b-kill', status: 'stopped', endedAt: started + 4_000, summary: null },
    ])
    expect(runs(target).slice(runsBeforeEnd)).toEqual([{ running: false, listed: true }])

    // A follow-up notification adds summary to b-kill, while conflicting reports cannot clobber
    // an already explicit terminal status.
    query.emit(
      system(query, {
        subtype: 'task_notification',
        task_id: 'b-kill',
        status: 'completed',
        summary: 'Process terminated',
        output_file: '',
      }),
      system(query, {
        subtype: 'task_notification',
        task_id: 'b-fail',
        status: 'completed',
        summary: 'Ignored late status',
        output_file: '',
      }),
    )
    await settle()
    expect(lists(target).at(-1)).toMatchObject([
      { id: 'b-fail', status: 'failed', summary: 'Build failed (exit code 1)' },
      { id: 'b-stop', status: 'stopped', summary: 'Stopped by user' },
      {
        id: 'b-kill',
        status: 'stopped',
        endedAt: started + 4_000,
        summary: 'Process terminated',
      },
    ])
    query.finish()
    await turn
  })

  it('keeps every running task and the latest twenty that ended', async () => {
    const { target, query, turn } = await open()
    const tasks = Array.from({ length: 25 }, (_, i) => ({
      task_id: `t${i}`,
      task_type: 'local_bash',
      description: `Job ${i}`,
    }))
    query.emit(system(query, { subtype: 'background_tasks_changed', tasks }))
    for (let i = 0; i < 24; i++) {
      query.emit(
        system(query, {
          subtype: 'task_notification',
          task_id: `t${i}`,
          status: i % 2 === 0 ? 'failed' : 'stopped',
          summary: `ended ${i}`,
          output_file: '',
        }),
      )
    }
    await settle()
    const list = lists(target).at(-1)!
    expect(list.filter((task) => task.status === 'running').map((task) => task.id)).toEqual(['t24'])
    expect(list).toHaveLength(21)
    expect(list.map((task) => task.id)).toEqual([
      ...Array.from({ length: 20 }, (_, i) => `t${i + 4}`),
      't24',
    ])
    expect(list[0]).toMatchObject({ id: 't4', status: 'failed', summary: 'ended 4' })
    expect(list[1]).toMatchObject({ id: 't5', status: 'stopped' })
    query.finish()
    await turn
  })

  it('empties the list when its Claude Code ends', async () => {
    const { s, target, sessionId, query, turn } = await open()
    query.emit(
      system(query, {
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'Serve' }],
      }),
    )
    await settle()
    expect(lists(target)).toHaveLength(1)
    query.finish()
    await turn
    await s.connection.closeSession(sessionId)
    expect(lists(target).at(-1)).toEqual([])
  })

  it('stops and reads the tasks of its own query', async () => {
    const { s, sessionId, query, turn } = await open()
    await s.connection.stopTask!(sessionId, 'b1')
    expect(query.calls).toContainEqual({ method: 'stopTask', args: ['b1'] })
    s.sdk.taskOutput = { output: 'x'.repeat(9000), total_bytes: 9000, truncated: false }
    const read = await s.connection.taskOutput!(sessionId, 'b1')
    expect(read).toEqual({ output: 'x'.repeat(8192), truncated: true })
    expect(query.calls).toContainEqual({ method: 'getTaskOutput', args: ['b1'] })
    query.finish()
    await turn
  })

  it('asks its own query a side question, with the earlier ones as history', async () => {
    const { s, sessionId, query, turn } = await open()
    const texts: string[] = []
    const events = { text: (answer: string) => texts.push(answer), step: () => {} }
    await expect(
      s.connection.sideQuestion!(
        sessionId,
        { question: 'Why?', history: [] },
        events,
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(SideQuestionUnsupported)
    s.sdk.sideAnswer = { response: 'Because.', synthetic: false }
    const answer = await s.connection.sideQuestion!(
      sessionId,
      { question: 'And then?', history: [{ question: 'Why?', answer: 'Because.' }] },
      events,
      new AbortController().signal,
    )
    expect(answer).toEqual({ text: 'Because.', synthetic: false, model: 'claude-opus-4-7' })
    expect(texts).toEqual(['Because.'])
    expect(query.calls).toContainEqual({
      method: 'askSideQuestion',
      args: [nativeSidePrompt('And then?'), [{ question: 'Why?', response: 'Because.' }]],
    })
    s.sdk.sideAnswer = { response: '(No answer available.)', synthetic: true }
    expect(
      await s.connection.sideQuestion!(
        sessionId,
        { question: 'Hm?', history: [] },
        events,
        new AbortController().signal,
      ),
    ).toEqual({ text: '(No answer available.)', synthetic: true })
    expect(texts).toEqual(['Because.'])
    await expect(
      s.connection.sideQuestion!(
        sessionId,
        {
          question: 'See screenshot',
          images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
          history: [],
        },
        events,
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(SideQuestionUnsupported)

    // Matching overrides stay on askSideQuestion, while differing overrides trigger fallback.
    s.sdk.sideAnswer = { response: 'Matched.', synthetic: false }
    await expect(
      s.connection.sideQuestion!(
        sessionId,
        { question: 'Different model', history: [], model: 'haiku' },
        events,
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(SideQuestionUnsupported)
    await expect(
      s.connection.sideQuestion!(
        sessionId,
        { question: 'Different effort', history: [], effort: 'low' },
        events,
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(SideQuestionUnsupported)
    await expect(
      s.connection.sideQuestion!(
        sessionId,
        { question: 'Different fast', history: [], fast: true },
        events,
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(SideQuestionUnsupported)

    // When the session runs on a concrete model, native sideQuestion records it on the answer.
    await s.connection.setConfigOption(sessionId, 'model', 'haiku')
    s.sdk.sideAnswer = { response: 'Quick answer.', synthetic: false }
    expect(
      await s.connection.sideQuestion!(
        sessionId,
        { question: 'Fast check?', history: [] },
        events,
        new AbortController().signal,
      ),
    ).toEqual({ text: 'Quick answer.', synthetic: false, model: 'haiku' })

    query.finish()
    await turn
  })

  it('frames native side questions with boundary instructions without mutating main thread state', async () => {
    const { s, target, sessionId, query, turn } = await open()
    const entriesBefore = target.entries()
    const sentBefore = [...target.sent]
    const effectsBefore = [...target.effects]
    const inputsBefore = [...query.inputs]
    const ask = { question: 'Can this project resume on another computer?', history: [] }

    s.sdk.sideAnswer = { response: 'Yes, by opening the same repository there.', synthetic: false }
    const texts: string[] = []
    const answer = await s.connection.sideQuestion!(
      sessionId,
      ask,
      { text: (text) => texts.push(text), step: () => {} },
      new AbortController().signal,
    )

    expect(answer).toEqual({
      text: 'Yes, by opening the same repository there.',
      synthetic: false,
      model: 'claude-opus-4-7',
    })
    expect(texts).toEqual(['Yes, by opening the same repository there.'])
    expect(ask.question).toBe('Can this project resume on another computer?')
    const call = query.calls.find((entry) => entry.method === 'askSideQuestion')
    expect(call).toEqual({
      method: 'askSideQuestion',
      args: [nativeSidePrompt('Can this project resume on another computer?'), null],
    })
    expect(String(call?.args[0])).toContain(NATIVE_SIDE_BOUNDARY)
    expect(String(call?.args[0])).toContain(
      'Side question:\nCan this project resume on another computer?',
    )

    // Main conversation prefix, streaming inputs, and thread state stay untouched.
    expect(s.sdk.queries).toHaveLength(1)
    expect(query.inputs).toEqual(inputsBefore)
    expect(target.entries()).toEqual(entriesBefore)
    expect(target.sent).toEqual(sentBefore)
    expect(target.effects).toEqual(effectsBefore)

    query.finish()
    await turn
  })

  const runs = (target: Target) =>
    target.effects.flatMap((effect) =>
      effect.kind === 'backgroundRunning'
        ? [{ running: effect.running, listed: effect.listed }]
        : [],
    )

  it('says when a background command stops running, so the session can be let go', async () => {
    const { target, query, turn } = await open()
    query.emit(
      system(query, {
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'Serve' }],
      }),
      system(query, {
        subtype: 'task_started',
        task_id: 'b1',
        description: 'Serve',
        task_type: 'local_bash',
        is_backgrounded: true,
      }),
    )
    await settle()
    expect(runs(target)).toEqual([{ running: true, listed: true }])
    query.emit(
      system(query, {
        subtype: 'task_notification',
        task_id: 'b1',
        status: 'completed',
        summary: 'done',
        output_file: '',
      }),
      system(query, { subtype: 'background_tasks_changed', tasks: [] }),
    )
    await settle()
    expect(runs(target)).toEqual([
      { running: true, listed: true },
      { running: false, listed: true },
    ])
    query.finish()
    await turn
  })

  it('counts background subagents as running work, and ambient tasks as none', async () => {
    const { target, query, turn } = await open()
    query.emit(
      system(query, {
        subtype: 'background_tasks_changed',
        tasks: [
          {
            task_id: 'agent-1',
            task_type: 'local_agent',
            subagent_type: 'Explore',
            description: 'Look',
          },
          { task_id: 'watch-1', task_type: 'local_bash', description: 'Watch', ambient: true },
        ],
      }),
    )
    await settle()
    expect(runs(target).at(-1)).toEqual({ running: true, listed: true })
    query.emit(
      system(query, {
        subtype: 'background_tasks_changed',
        tasks: [
          { task_id: 'watch-1', task_type: 'local_bash', description: 'Watch', ambient: true },
        ],
      }),
    )
    await settle()
    expect(runs(target).at(-1)).toEqual({ running: false, listed: true })
    query.finish()
    await turn
  })

  it('keeps a command backgrounded by a Claude Code that sends no list as running', async () => {
    const { target, query, turn } = await open()
    query.emit(
      system(query, {
        subtype: 'task_started',
        task_id: 'b1',
        description: 'Serve',
        task_type: 'local_bash',
        is_backgrounded: true,
      }),
    )
    await settle()
    expect(runs(target)).toEqual([{ running: true, listed: false }])
    query.emit(
      system(query, {
        subtype: 'task_updated',
        task_id: 'b1',
        patch: { status: 'completed' },
      }),
    )
    await settle()
    expect(runs(target).at(-1)).toEqual({ running: false, listed: false })
    query.finish()
    await turn
  })

  it('says again as a turn ends that nothing runs, as when a command never started', async () => {
    const { target, query, turn } = await open()
    query.emit(
      system(query, {
        subtype: 'task_started',
        task_id: 'b1',
        description: 'Serve',
        task_type: 'local_bash',
        is_backgrounded: true,
      }),
      system(query, { subtype: 'task_updated', task_id: 'b1', patch: { status: 'completed' } }),
      // A second command whose permission is then denied: it never starts.
      assistant(query, 'msg_c', [
        {
          type: 'tool_use',
          id: 'toolu_c',
          name: 'Bash',
          input: { command: 'sleep 60', run_in_background: true },
        },
      ]),
    )
    await settle()
    const kinds = () =>
      target.effects.flatMap((effect) =>
        effect.kind === 'background' || effect.kind === 'backgroundRunning'
          ? [effect.kind === 'background' ? 'started' : effect.running ? 'running' : 'none']
          : [],
      )
    expect(kinds().at(-1)).toBe('started')
    query.finish()
    await turn
    expect(kinds().at(-1)).toBe('none')
  })

  // What the host believes after these effects: work runs on beside the turn, or none does.
  const worked = (target: Target) =>
    target.effects.reduce(
      (now, effect) =>
        effect.kind === 'background'
          ? true
          : effect.kind === 'backgroundRunning'
            ? effect.running
            : now,
      false,
    )

  it('counts no command that runs in the foreground as background work', async () => {
    const { target, query, turn } = await open()
    // Claude Code reports a foreground command that takes a few seconds, and sends no list.
    query.emit(
      system(query, {
        subtype: 'task_started',
        task_id: 'fg-1',
        description: 'Sleep for 9 seconds',
        task_type: 'local_bash',
        is_backgrounded: false,
      }),
      system(query, {
        subtype: 'task_notification',
        task_id: 'fg-1',
        status: 'completed',
        summary: 'done',
        output_file: '',
      }),
    )
    await settle()
    query.finish()
    await turn
    expect(worked(target)).toBe(false)
  })

  it('counts no ambient task as background work', async () => {
    const { target, query, turn } = await open()
    query.emit(
      system(query, {
        subtype: 'task_started',
        task_id: 'ambient-1',
        description: 'Watch',
        task_type: 'local_bash',
        ambient: true,
      }),
    )
    await settle()
    query.finish()
    await turn
    expect(worked(target)).toBe(false)
  })

  it('still counts a task from a Claude Code that does not say where it runs', async () => {
    const { target, query, turn } = await open()
    query.emit(
      system(query, {
        subtype: 'task_started',
        task_id: 'old-1',
        description: 'Serve',
        task_type: 'local_bash',
      }),
    )
    await settle()
    query.finish()
    await turn
    expect(worked(target)).toBe(true)
  })

  const backgroundCommand = (query: FakeQuery, id: string) =>
    assistant(query, `msg_${id}`, [
      {
        type: 'tool_use',
        id,
        name: 'Bash',
        input: { command: 'sleep 60', run_in_background: true },
      },
    ])

  it('takes back a background command that was refused, as nothing started', async () => {
    const { target, query, turn } = await open()
    query.emit(backgroundCommand(query, 'toolu_d'))
    await settle()
    expect(worked(target)).toBe(true)
    query.emit(toolResult(query, 'toolu_d', 'Permission to use Bash has been denied.', true))
    await settle()
    expect(worked(target)).toBe(false)
    query.finish()
    await turn
    expect(worked(target)).toBe(false)
  })

  it('keeps the background commands that started when another one was refused', async () => {
    const { target, query, turn } = await open()
    query.emit(backgroundCommand(query, 'toolu_e'), backgroundCommand(query, 'toolu_f'))
    await settle()
    query.emit(toolResult(query, 'toolu_e', 'Command running in background with ID: e.'))
    query.emit(toolResult(query, 'toolu_f', 'Permission to use Bash has been denied.', true))
    await settle()
    query.finish()
    await turn
    expect(worked(target)).toBe(true)
  })

  it('registers fallback background work when a streamed preview completes with run_in_background', async () => {
    const { target, query, turn } = await open()
    query.emit(
      stream(query, { type: 'message_start', message: { id: 'msg_stream_bg' } }),
      stream(query, {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_stream_bg', name: 'Bash', input: {} },
      }),
    )
    await settle()
    expect(worked(target)).toBe(false)
    expect(target.entries()).toMatchObject([
      { kind: 'tool', id: 't:toolu_stream_bg', title: 'Terminal', status: 'pending' },
    ])

    query.emit(
      assistant(query, 'msg_stream_bg', [
        {
          type: 'tool_use',
          id: 'toolu_stream_bg',
          name: 'Bash',
          input: { command: 'sleep 60', run_in_background: true },
        },
      ]),
      toolResult(query, 'toolu_stream_bg', 'Command running in background with ID: bg-1.'),
    )
    await settle()
    expect(target.entries()).toMatchObject([
      { kind: 'tool', id: 't:toolu_stream_bg', title: 'sleep 60', status: 'completed' },
    ])
    expect(target.effects.filter((effect) => effect.kind === 'background')).toHaveLength(1)
    query.finish()
    await turn
    expect(worked(target)).toBe(true)
  })

  it('rolls back a refused streamed background command and keeps registration idempotent across permission checks', async () => {
    const { s, target, query, turn } = await open()
    query.emit(
      stream(query, { type: 'message_start', message: { id: 'msg_stream_deny' } }),
      stream(query, {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_stream_deny', name: 'Bash', input: {} },
      }),
      assistant(query, 'msg_stream_deny', [
        {
          type: 'tool_use',
          id: 'toolu_stream_deny',
          name: 'Bash',
          input: { command: 'sleep 60', run_in_background: true },
        },
      ]),
    )
    await settle()
    expect(target.effects.filter((effect) => effect.kind === 'background')).toHaveLength(1)

    const asking = s.sdk.last.options.canUseTool!(
      'Bash',
      { command: 'sleep 60', run_in_background: true },
      { signal: new AbortController().signal, toolUseID: 'toolu_stream_deny' },
    )
    await settle()
    expect(target.effects.filter((effect) => effect.kind === 'background')).toHaveLength(1)
    target.asked[0]!.answer({ optionId: 'reject-once' })
    await expect(asking).resolves.toMatchObject({ behavior: 'deny' })

    query.emit(
      toolResult(query, 'toolu_stream_deny', 'Permission to use Bash has been denied.', true),
    )
    await settle()
    expect(worked(target)).toBe(false)
    query.finish()
    await turn
    expect(worked(target)).toBe(false)
  })

  it('skips fallback background registration for streamed previews once native task lists are active', async () => {
    const { target, query, turn } = await open()
    query.emit(
      system(query, { subtype: 'background_tasks_changed', tasks: [] }),
      stream(query, { type: 'message_start', message: { id: 'msg_stream_listed' } }),
      stream(query, {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_stream_listed', name: 'Bash', input: {} },
      }),
      assistant(query, 'msg_stream_listed', [
        {
          type: 'tool_use',
          id: 'toolu_stream_listed',
          name: 'Bash',
          input: { command: 'sleep 60', run_in_background: true },
        },
      ]),
    )
    await settle()
    expect(target.effects.filter((effect) => effect.kind === 'background')).toEqual([])
    expect(worked(target)).toBe(false)
    query.finish()
    await turn
    expect(worked(target)).toBe(false)
  })

  it('reads the scheduled jobs that will wake the session from its Stop hook', async () => {
    const { s, target, sessionId, query, turn } = await open()
    const stop = s.sdk.last.options.hooks?.Stop?.[0]?.hooks[0]
    expect(stop).toBeDefined()
    const signal = new AbortController().signal
    const fire = (crons: import('./sdk').SessionCronSummary[] | undefined) =>
      stop!(
        {
          hook_event_name: 'Stop',
          session_id: sessionId,
          stop_hook_active: false,
          ...(crons ? { session_crons: crons } : {}),
        },
        undefined,
        { signal },
      )
    const jobs = () =>
      target.effects.flatMap((effect) => (effect.kind === 'scheduled' ? [effect.jobs] : []))
    await fire([{ id: 'c1', schedule: '*/5 * * * *', recurring: true, prompt: 'check' }])
    await settle()
    expect(jobs()).toEqual([1])
    expect(target.effects).toContainEqual({ kind: 'scheduled', jobs: 1, recurring: 1 })
    const latestTasks = () =>
      [...target.effects].reverse().find((effect) => effect.kind === 'tasks')?.tasks ?? []
    expect(latestTasks()).toMatchObject([
      {
        id: 'c1',
        status: 'running',
        title: 'check',
        stopCapability: 'ask_agent',
        outputReadable: false,
        schedule: { mode: 'cron', cron: '*/5 * * * *', recurring: true, survivesRestart: true },
      },
    ])
    expect(latestTasks()[0]?.schedule?.fireAt).toBeTypeOf('number')
    expect(s.connection.cancelTaskPrompt?.(sessionId, 'c1')).toContain('CronDelete')
    // A Claude Code that does not say keeps what was known.
    await fire(undefined)
    await settle()
    expect(jobs()).toEqual([1])
    // A ScheduleWakeup one-shot task that only appears in Stop's session_crons (never had CronCreate).
    await fire([
      {
        id: 'wake-1',
        schedule: '45 19 * * *',
        recurring: false,
        prompt: 'Check CI after build finishes',
      },
    ])
    await settle()
    expect(target.effects).toContainEqual({ kind: 'scheduled', jobs: 1, recurring: 0 })
    const wakeTask = latestTasks().find((task) => task.id === 'wake-1')
    expect(wakeTask).toMatchObject({
      id: 'wake-1',
      status: 'running',
      title: 'Check CI after build finishes',
      schedule: { mode: 'cron', cron: '45 19 * * *', recurring: false, survivesRestart: true },
    })
    expect(wakeTask?.schedule?.fireAt).toBeTypeOf('number')
    await fire([])
    await settle()
    expect(jobs()).toEqual([1, 1, 0])
    expect(latestTasks().filter((task) => task.status === 'running')).toEqual([])
    query.finish()
    await turn
  })

  it('tracks CronCreate, CronDelete, and CronList (clearing on empty, preserving on timeout/error, and ignoring background_tasks_changed)', async () => {
    const { s, target, sessionId, query, turn } = await open()
    const stop = s.sdk.last.options.hooks?.Stop?.[0]?.hooks[0]
    const signal = new AbortController().signal
    const latestTasks = () =>
      [...target.effects].reverse().find((effect) => effect.kind === 'tasks')?.tasks ?? []
    const latestScheduled = () =>
      [...target.effects].reverse().find((effect) => effect.kind === 'scheduled')?.jobs ?? 0

    // One-shot CronCreate (recurring: false)
    query.emit({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'm-cron-1',
        content: [
          {
            type: 'tool_use',
            id: 'tu-cron-1',
            name: 'CronCreate',
            input: { cron: '30 18 * * *', prompt: 'Send evening summary', recurring: false },
          },
        ],
      },
    })
    query.emit({
      type: 'user',
      session_id: sessionId,
      tool_use_result: { id: 'job-once-1', cron: '30 18 * * *', recurring: false },
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu-cron-1',
            content: 'Scheduled one-shot job job-once-1',
          },
        ],
      },
    })
    await settle()
    expect(latestScheduled()).toBe(1)
    expect(latestTasks()).toMatchObject([
      {
        id: 'job-once-1',
        title: 'Send evening summary',
        status: 'running',
        stopCapability: 'ask_agent',
        schedule: { mode: 'cron', cron: '30 18 * * *', recurring: false, survivesRestart: true },
      },
    ])
    const createdFireAt = latestTasks()[0]?.schedule?.fireAt
    expect(createdFireAt).toBeTypeOf('number')

    // Turn-end Stop hook reports real SDK shape (`schedule`, no `cron`): must preserve cron & fireAt.
    await stop!(
      {
        hook_event_name: 'Stop',
        session_id: sessionId,
        stop_hook_active: false,
        session_crons: [
          {
            id: 'job-once-1',
            schedule: '30 18 * * *',
            recurring: false,
            prompt: 'Send evening summary',
          },
        ],
      },
      undefined,
      { signal },
    )
    await settle()
    expect(latestTasks()).toMatchObject([
      {
        id: 'job-once-1',
        status: 'running',
        schedule: {
          mode: 'cron',
          cron: '30 18 * * *',
          fireAt: createdFireAt,
          recurring: false,
          survivesRestart: true,
        },
      },
    ])

    // CronList omitting cron/fireAt/recurring preserves known metadata on existing jobs and
    // treats unseen jobs without `recurring` as one-shot (`recurring: false`).
    query.emit({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'm-list-partial',
        content: [{ type: 'tool_use', id: 'tu-list-partial', name: 'CronList', input: {} }],
      },
    })
    query.emit({
      type: 'user',
      session_id: sessionId,
      tool_use_result: {
        jobs: [
          { id: 'job-once-1', prompt: 'Send evening summary' },
          { id: 'job-unseen-1', cron: '0 20 * * *', prompt: 'One-shot check' },
        ],
      },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu-list-partial', content: '2 jobs' }],
      },
    })
    await settle()
    expect(latestScheduled()).toBe(2)
    expect(latestTasks().find((t) => t.id === 'job-once-1')).toMatchObject({
      schedule: { cron: '30 18 * * *', fireAt: createdFireAt, recurring: false },
    })
    expect(latestTasks().find((t) => t.id === 'job-unseen-1')).toMatchObject({
      schedule: { cron: '0 20 * * *', recurring: false, survivesRestart: true },
    })

    // Remove the extra unseen job before testing empty-list clearing below.
    await stop!(
      {
        hook_event_name: 'Stop',
        session_id: sessionId,
        stop_hook_active: false,
        session_crons: [
          {
            id: 'job-once-1',
            schedule: '30 18 * * *',
            recurring: false,
            prompt: 'Send evening summary',
          },
        ],
      },
      undefined,
      { signal },
    )
    await settle()
    expect(latestScheduled()).toBe(1)

    // Empty background_tasks_changed must NOT wipe out scheduled cron jobs.
    query.emit({
      type: 'system',
      subtype: 'background_tasks_changed',
      session_id: sessionId,
      tasks: [],
    })
    await settle()
    expect(latestScheduled()).toBe(1)
    expect(latestTasks().filter((task) => task.status === 'running')).toHaveLength(1)

    // Temporary CronList timeout/error must NOT clear active scheduled jobs.
    query.emit({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'm-list-err',
        content: [{ type: 'tool_use', id: 'tu-list-err', name: 'CronList', input: {} }],
      },
    })
    query.emit({
      type: 'user',
      session_id: sessionId,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu-list-err',
            is_error: true,
            content: 'Request timed out',
          },
        ],
      },
    })
    await settle()
    expect(latestScheduled()).toBe(1)
    expect(latestTasks().filter((task) => task.status === 'running')).toHaveLength(1)

    // CronList returning empty list clears active scheduled jobs.
    query.emit({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'm-list-empty',
        content: [{ type: 'tool_use', id: 'tu-list-empty', name: 'CronList', input: {} }],
      },
    })
    query.emit({
      type: 'user',
      session_id: sessionId,
      tool_use_result: [],
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu-list-empty',
            content: 'No scheduled jobs.',
          },
        ],
      },
    })
    await settle()
    expect(latestScheduled()).toBe(0)
    expect(latestTasks().filter((task) => task.status === 'running')).toEqual([])

    // Create another and cancel via CronDelete.
    query.emit({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'm-cron-2',
        content: [
          {
            type: 'tool_use',
            id: 'tu-cron-2',
            name: 'CronCreate',
            input: { cron: '0 9 * * *', prompt: 'Morning check', recurring: true },
          },
        ],
      },
    })
    query.emit({
      type: 'user',
      session_id: sessionId,
      tool_use_result: { id: 'job-rec-2', cron: '0 9 * * *', recurring: true },
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu-cron-2', content: 'Created job job-rec-2' },
        ],
      },
    })
    await settle()
    expect(latestScheduled()).toBe(1)

    query.emit({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: 'm-del-2',
        content: [
          { type: 'tool_use', id: 'tu-del-2', name: 'CronDelete', input: { id: 'job-rec-2' } },
        ],
      },
    })
    query.emit({
      type: 'user',
      session_id: sessionId,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu-del-2', content: 'Deleted job-rec-2' }],
      },
    })
    await settle()
    expect(latestScheduled()).toBe(0)
    expect(latestTasks().filter((task) => task.status === 'running')).toEqual([])

    query.finish()
    await turn
  })
})

describe('prompt suggestions', () => {
  const suggestions = (target: Target) =>
    target.effects.flatMap((effect) => (effect.kind === 'suggestion' ? [effect.text] : []))

  it('asks Claude Code for them only for a session that wants them on CLI >= 2.1.280, never a hidden or older CLI session', async () => {
    const s = await setup()
    await s.connection.newSession('/repo')
    expect(s.sdk.last.options.promptSuggestions).toBeUndefined()
    await s.connection.newSession('/repo', { suggestions: true })
    expect(s.sdk.last.options.promptSuggestions).toBe(true)
    await s.connection.newSession('/repo', { suggestions: true, hidden: 'side' })
    expect(s.sdk.last.options.promptSuggestions).toBeUndefined()

    // Older CLI (< 2.1.280) cannot pause suggestions when backgrounded, so keep them off.
    const older = await setup({}, undefined, { cliVersion: '2.1.279' })
    await older.connection.newSession('/repo', { suggestions: true })
    expect(older.sdk.last.options.promptSuggestions).toBeUndefined()

    // Unproven / missing CLI version also stays off (fail-closed).
    const unknown = await setup({}, undefined, { cliVersion: null })
    await unknown.connection.newSession('/repo', { suggestions: true })
    expect(unknown.sdk.last.options.promptSuggestions).toBeUndefined()
  })

  it('passes on the suggestion that comes after the turn went idle', async () => {
    const s = await setup()
    const target = new Target()
    const { sessionId } = await s.connection.newSession('/repo', { suggestions: true })
    s.connection.register(sessionId, target)
    s.sdk.script = (query) => {
      query.running()
      query.finish()
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    s.sdk.last.emit({
      type: 'prompt_suggestion',
      suggestion: 'run the tests',
      session_id: sessionId,
    })
    await settle()
    expect(suggestions(target)).toEqual(['run the tests'])
    expect(s.ignored).not.toContain('prompt_suggestion')
  })

  it('drops a suggestion that comes once the next turn started, and an empty one', async () => {
    const s = await setup()
    const target = new Target()
    const { sessionId } = await s.connection.newSession('/repo', { suggestions: true })
    s.connection.register(sessionId, target)
    let prompts = 0
    s.sdk.script = (query) => {
      query.running()
      if (++prompts === 1) query.finish()
    }
    await s.connection.prompt(sessionId, [{ type: 'text', text: 'Hi' }])
    s.sdk.last.emit({ type: 'prompt_suggestion', suggestion: '  ', session_id: sessionId })
    const next = s.connection.prompt(sessionId, [{ type: 'text', text: 'Go on' }])
    await settle()
    s.sdk.last.emit({ type: 'prompt_suggestion', suggestion: 'go on', session_id: sessionId })
    await settle()
    expect(suggestions(target)).toEqual([])
    s.sdk.last.finish()
    await next
  })
})

describe('prompt content', () => {
  it('sends images as base64 and files as links, an embedded one with its text', () => {
    expect(
      promptContent([
        { type: 'text', text: 'See' },
        { type: 'image', mimeType: 'image/png', data: 'AAA' },
        { type: 'resource_link', uri: 'file:///repo/b.bin', name: 'b.bin' },
        {
          type: 'resource',
          resource: { uri: 'file:///repo/a.ts', mimeType: 'text/plain', text: 'x' },
        },
      ]),
    ).toEqual([
      { type: 'text', text: 'See' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
      { type: 'text', text: '[@b.bin](file:///repo/b.bin)' },
      { type: 'text', text: '[@a.ts](file:///repo/a.ts)' },
      { type: 'text', text: '\n<context ref="file:///repo/a.ts">\nx\n</context>' },
    ])
  })
})

describe('session titles', () => {
  it("takes a stored title for the user's only when a /rename gave it (#9861)", async () => {
    const ai = (title: string) => ({ type: 'ai-title', aiTitle: title })
    const custom = (title: string) => ({ type: 'custom-title', customTitle: title })
    const command = (title: string) => ({
      type: 'system',
      subtype: 'local_command',
      content: `<command-name>/rename</command-name>\n<command-message>rename</command-message>\n<command-args>${title}</command-args>`,
    })
    const answer = (title: string) => ({
      type: 'user',
      message: {
        role: 'user',
        content: `<local-command-stdout>Session renamed to: ${title}</local-command-stdout>`,
      },
    })
    const quoted = {
      type: 'user',
      message: {
        role: 'user',
        content: 'What does <command-name>/rename</command-name> do?',
      },
    }
    const cases: { title: string; records: object[]; noted?: object; byUser: boolean }[] = [
      { title: 'Icon concepts', records: [ai('Icon concepts')], byUser: false },
      { title: 'Icon concepts', records: [quoted, ai('Icon concepts')], byUser: false },
      // Kettu stores the titles it had generated the same way a rename does.
      { title: 'Icon concepts', records: [custom('Icon concepts')], byUser: false },
      { title: 'My icons', records: [command('My icons'), custom('My icons')], byUser: true },
      // A bare /rename has Claude Code pick the name, which only its answer tells.
      { title: 'My icons', records: [answer('My icons'), custom('My icons')], byUser: true },
      {
        title: 'My icons',
        records: [ai('Icon concepts'), command('My icons'), custom('My icons')],
        byUser: true,
      },
      {
        title: 'My icons',
        records: [command('My icons'), custom('My icons'), ai('Icon concepts')],
        byUser: true,
      },
      // Another title stored since the rename is not the user's.
      {
        title: 'Icon concepts',
        records: [command('My icons'), custom('My icons'), custom('Icon concepts')],
        byUser: false,
      },
      {
        title: 'My icons',
        records: [custom('My icons')],
        noted: { customTitle: 'My icons', by: 'user', at: 1 },
        byUser: true,
      },
      {
        title: 'Icon concepts',
        records: [custom('Icon concepts')],
        noted: { customTitle: 'Icon concepts', by: 'host', at: 1 },
        byUser: false,
      },
    ]
    for (const { title, records, noted, byUser } of cases) {
      const config = await mkdtemp(path.join(os.tmpdir(), 'kettu-claude-titles-'))
      dirs.push(config)
      const s = await setup({ CLAUDE_CONFIG_DIR: config })
      const target = new Target()
      const { sessionId } = await s.connection.newSession('/repo')
      s.connection.register(sessionId, target)
      const folder = path.join(config, 'projects', 'any')
      await mkdir(path.join(folder, sessionId), { recursive: true })
      await writeFile(
        path.join(folder, `${sessionId}.jsonl`),
        records.map((record) => JSON.stringify(record)).join('\n'),
      )
      if (noted) {
        await writeFile(path.join(folder, sessionId, 'custom-title.json'), JSON.stringify(noted))
      }
      s.sdk.infos.set(sessionId, {
        sessionId,
        summary: title,
        customTitle: title,
        lastModified: 1,
      })
      s.sdk.script = (query) => {
        query.running()
        query.finish()
      }
      await s.connection.prompt(sessionId, [
        { type: 'text', text: 'Draw several concepts for the app icon' },
      ])
      await vi.waitFor(() => expect(target.thread.session.title).toBe(title))
      expect(target.effects.filter((effect) => effect.kind === 'title')).toEqual([
        { kind: 'title', title, ...(byUser ? { byUser: true } : {}) },
      ])
      expect(await s.connection.titleRenamed!(sessionId, title)).toBe(byUser)
    }
  })

  it('generates and stores a title when the session does not already have a fixed one', async () => {
    const s = await setup()
    s.sdk.generatedTitle = 'Debug port isolation'
    s.sdk.script = (query) => {
      query.running()
      query.finish()
    }
    const target = new Target()
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, target)
    await s.connection.prompt(sessionId, [
      { type: 'text', text: 'Investigate KETTU_USER_DATA and debug port isolation' },
    ])
    await vi.waitFor(() => expect(target.thread.session.title).toBe('Debug port isolation'))
    expect(target.effects).toContainEqual({ kind: 'title', title: 'Debug port isolation' })
    expect(s.sdk.last.calls.some((call) => call.method === 'generateSessionTitle')).toBe(true)
    expect(s.sdk.last.calls.some((call) => call.method === 'renameSession')).toBe(true)
  })

  it('titles an image-only first prompt from the assistant reply without letting Kettu preambles trigger early titling (#7728)', async () => {
    const s = await setup()
    s.sdk.generatedTitle = 'Windows Update permission error'
    s.sdk.script = (query) => {
      query.running()
      query.emit({
        type: 'assistant',
        message: {
          id: 'msg_img_reply',
          model: 'claude-sonnet-4-6',
          content: [
            {
              type: 'text',
              text: 'The screenshot shows Windows Update error 0x80070005 caused by missing permissions.',
            },
          ],
        },
        parent_tool_use_id: null,
        uuid: 'uuid-img-reply',
        session_id: query.sessionId,
      })
      query.finish()
    }
    const target = new Target()
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, target)
    await s.connection.prompt(sessionId, [
      { type: 'text', text: '<kettu-guide>\nYou are working in Kettu.\n</kettu-guide>\n\n' },
      { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    ])
    await vi.waitFor(() =>
      expect(target.thread.session.title).toBe('Windows Update permission error'),
    )
    const genCalls = s.sdk.last.calls.filter((call) => call.method === 'generateSessionTitle')
    expect(genCalls).toHaveLength(1)
    expect(genCalls[0]?.args[0]).toContain('0x80070005')
    expect(genCalls[0]?.args[0]).not.toContain('kettu-guide')
  })

  it('skips title generation when opened with a fixed title', async () => {
    const s = await setup()
    s.sdk.generatedTitle = 'Generated replacement title'
    s.sdk.script = (query) => {
      query.running()
      query.finish()
    }
    const target = new Target()
    target.thread = {
      ...target.thread,
      session: { ...target.thread.session, title: 'Caller-given title' },
    }
    const { sessionId } = await s.connection.newSession('/repo', { titled: true })
    s.connection.register(sessionId, target)
    await s.connection.prompt(sessionId, [
      { type: 'text', text: 'Investigate KETTU_USER_DATA and debug port isolation' },
    ])
    await settle()
    expect(target.thread.session.title).toBe('Caller-given title')
    expect(target.effects.filter((effect) => effect.kind === 'title')).toEqual([])
    expect(s.sdk.last.calls.some((call) => call.method === 'generateSessionTitle')).toBe(false)
    expect(s.sdk.last.calls.some((call) => call.method === 'renameSession')).toBe(false)
  })

  it('syncs system/session_title_changed without logging ignored and prevents generateSessionTitle from clobbering it', async () => {
    const s = await setup()
    s.sdk.generatedTitle = 'Generated Title Should Not Clobber'
    let releaseGenerate!: (title: string | null) => void
    const baseQuery = s.sdk.query.bind(s.sdk)
    s.sdk.query = (params) => {
      const query = baseQuery(params) as FakeQuery
      const origGen = query.generateSessionTitle.bind(query)
      query.generateSessionTitle = async (description, options) => {
        void origGen
        query.calls.push({ method: 'generateSessionTitle', args: [description, options] })
        return await new Promise<string | null>((resolve) => {
          releaseGenerate = resolve
        })
      }
      return query
    }
    s.sdk.script = (query) => {
      query.running()
      query.emit({
        type: 'system',
        subtype: 'session_title_changed',
        title: 'Hook Session Title',
        session_id: query.sessionId,
      })
      query.finish()
    }
    const target = new Target()
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, target)
    await s.connection.prompt(sessionId, [
      { type: 'text', text: 'Investigate auth timeout on custom gateway' },
    ])
    await vi.waitFor(() => expect(target.thread.session.title).toBe('Hook Session Title'))
    releaseGenerate('Generated Title Should Not Clobber')
    await settle()

    expect(target.thread.session.title).toBe('Hook Session Title')
    expect(target.effects.filter((effect) => effect.kind === 'title')).toEqual([
      { kind: 'title', title: 'Hook Session Title' },
    ])
    expect(s.ignored).toEqual([])
    expect(s.sdk.last.calls.some((call) => call.method === 'renameSession')).toBe(false)

    // Subsequent system/session_title_changed (e.g. /rename) syncs cleanly too.
    s.sdk.last.emit({
      type: 'system',
      subtype: 'session_title_changed',
      title: 'Renamed Inside Claude',
      session_id: sessionId,
    })
    await vi.waitFor(() => expect(target.thread.session.title).toBe('Renamed Inside Claude'))
    expect(s.ignored).toEqual([])
  })

  it('queues early system/session_title_changed before register and suppresses hidden session title updates', async () => {
    const s = await setup()
    s.sdk.generatedTitle = 'Should Not Run'
    const { sessionId } = await s.connection.newSession('/repo')
    // Emitted before register() (e.g. SessionStart hook).
    s.sdk.last.emit({
      type: 'system',
      subtype: 'session_title_changed',
      title: 'Early Hook Title',
      session_id: sessionId,
    })
    await settle()
    const target = new Target()
    s.connection.register(sessionId, target)
    expect(target.thread.session.title).toBe('Early Hook Title')

    await s.connection.prompt(sessionId, [
      { type: 'text', text: 'Investigate auth timeout on custom gateway' },
    ])
    await settle()
    expect(s.sdk.last.calls.some((call) => call.method === 'generateSessionTitle')).toBe(false)
    expect(s.ignored).toEqual([])

    // Hidden sessions ignore session_title_changed silently without logging ignored.
    const hidden = await s.connection.newSession('/repo', { hidden: 'titles' })
    const hiddenTarget = new Target()
    s.connection.register(hidden.sessionId, hiddenTarget)
    s.sdk.last.emit({
      type: 'system',
      subtype: 'session_title_changed',
      title: 'Hidden Title',
      session_id: hidden.sessionId,
    })
    await settle()
    expect(hiddenTarget.thread.session.title).toBeNull()
    expect(s.ignored).toEqual([])
  })

  it('classifies official Claude vs custom gateway models for generate_session_title safety', () => {
    for (const official of [
      'default',
      'haiku',
      'sonnet',
      'opus[1m]',
      'fable',
      'claude-haiku-4-5-20251001',
      'claude-sonnet-4-6[1m]',
      'claude-opus-5-5',
      'claude-3-5-haiku-20241022',
      'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      'claude-haiku-4-5@20251001',
    ]) {
      expect(isRecognizedClaudeModel(official)).toBe(true)
    }
    for (const custom of [
      '',
      'group/deepseekv41f[1m]',
      'auto/deepseek-v4.1-flash[1m]',
      'auto/claude-sonnet-4-6',
      'deepseek-chat',
      'glm-4.7',
      'corp-sonnet',
    ]) {
      expect(isRecognizedClaudeModel(custom)).toBe(false)
    }

    expect(
      canUseClaudeGenerateSessionTitle({
        customGateway: false,
        smallFastModel: null,
        defaultHaikuModel: null,
        configuredModel: null,
        choiceModel: 'default',
        observedModel: null,
        listedModels: [],
      }),
    ).toBe(true)
    expect(
      canUseClaudeGenerateSessionTitle({
        customGateway: true,
        smallFastModel: 'group/deepseekv41f[1m]',
        defaultHaikuModel: 'group/deepseekv41f[1m]',
        configuredModel: 'group/deepseekv41f[1m]',
        choiceModel: 'group/deepseekv41f[1m]',
        observedModel: null,
        listedModels: [],
      }),
    ).toBe(false)
    expect(
      canUseClaudeGenerateSessionTitle({
        customGateway: true,
        smallFastModel: null,
        defaultHaikuModel: null,
        configuredModel: null,
        choiceModel: 'auto/claude-sonnet-4-6',
        observedModel: null,
        listedModels: [
          {
            value: 'auto/claude-sonnet-4-6',
            resolvedModel: 'claude-sonnet-4-6',
            displayName: 'Claude Sonnet 4.6',
            description: '',
          },
        ],
      }),
    ).toBe(false)
    expect(
      canUseClaudeGenerateSessionTitle({
        customGateway: true,
        smallFastModel: null,
        defaultHaikuModel: null,
        configuredModel: 'claude-sonnet-4-6',
        choiceModel: 'claude-sonnet-4-6',
        observedModel: null,
        listedModels: [],
      }),
    ).toBe(true)
  })

  it('skips generateSessionTitle and clears per-session ownTitles on custom gateways with non-Anthropic models (#7354)', async () => {
    const s = await setup()
    s.sdk.settings = {
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        ANTHROPIC_AUTH_TOKEN: 'magpie-token',
        ANTHROPIC_SMALL_FAST_MODEL: 'group/deepseekv41f[1m]',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'group/deepseekv41f[1m]',
      },
      model: 'group/deepseekv41f[1m]',
    }
    s.sdk.generatedTitle = 'Should Never Be Asked'
    s.sdk.script = (query) => {
      query.running()
      query.finish()
    }
    const target = new Target()
    const { sessionId } = await s.connection.newSession('/repo')
    s.connection.register(sessionId, target)

    expect(s.connection.ownTitlesFor?.(sessionId)).toBeNull()
    expect(s.connection.ownTitlesFor?.('missing-session')).toBeUndefined()

    await s.connection.prompt(sessionId, [
      { type: 'text', text: 'Investigate gateway title generation with DeepSeek model' },
    ])
    await settle()

    expect(s.sdk.last.calls.some((call) => call.method === 'generateSessionTitle')).toBe(false)
    expect(target.thread.session.title).toBeNull()

    // Explicit system/session_title_changed still syncs cleanly on custom gateways.
    s.sdk.last.emit({
      type: 'system',
      subtype: 'session_title_changed',
      title: 'Gateway Hook Title',
      session_id: sessionId,
    })
    await vi.waitFor(() => expect(target.thread.session.title).toBe('Gateway Hook Title'))
    expect(s.ignored).toEqual([])
  })

  it('updates ownTitlesFor dynamically when switching to a custom gateway model and emits titleFallback on runtime failure', async () => {
    const s = await setup()
    s.sdk.settings = {
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        ANTHROPIC_AUTH_TOKEN: 'magpie-token',
      },
    }
    s.sdk.init = {
      ...s.sdk.init,
      models: [
        { value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', description: '' },
        { value: 'group/deepseekv41f[1m]', displayName: 'DeepSeek V4.1F', description: '' },
      ],
    }

    // 1. Switching to a non-Anthropic model on a custom gateway disables native generateSessionTitle.
    const switched = await s.connection.newSession('/repo')
    expect(s.connection.ownTitlesFor?.(switched.sessionId)).toBe('sent')
    await s.connection.setConfigOption(switched.sessionId, 'model', 'group/deepseekv41f[1m]')
    expect(s.connection.ownTitlesFor?.(switched.sessionId)).toBeNull()

    // 2. Runtime unrecognized_model error on generateSessionTitle flips ownTitlesFor to null and emits titleFallback.
    s.sdk.titleError = new Error(
      '[claude-code:unrecognized_model] {"model":"group/deepseekv41f[1m]","query_source":"generate_session_title"}',
    )
    const fallbackTarget = new Target()
    const opened = await s.connection.newSession('/repo')
    s.connection.register(opened.sessionId, fallbackTarget)
    expect(s.connection.ownTitlesFor?.(opened.sessionId)).toBe('sent')
    await s.connection.prompt(opened.sessionId, [
      { type: 'text', text: 'Investigate runtime unrecognized_model fallback' },
    ])
    await vi.waitFor(() => expect(fallbackTarget.effects).toContainEqual({ kind: 'titleFallback' }))
    expect(s.connection.ownTitlesFor?.(opened.sessionId)).toBeNull()
    const callsAfterFirst = s.sdk.last.calls.filter(
      (call) => call.method === 'generateSessionTitle',
    ).length
    expect(callsAfterFirst).toBe(1)

    // Subsequent turns do not call generateSessionTitle again after nativeTitleFailed.
    s.sdk.titleError = null
    await s.connection.prompt(opened.sessionId, [
      { type: 'text', text: 'Follow up after fallback on custom gateway' },
    ])
    await settle()
    expect(s.sdk.last.calls.filter((call) => call.method === 'generateSessionTitle').length).toBe(
      callsAfterFirst,
    )
  })
})

describe('the connection', () => {
  it('ends every query when it closes', async () => {
    const s = await setup()
    await s.connection.newSession('/repo')
    s.connection.close()
    await s.connection.closed
    expect(s.sdk.last.closed).toBe(true)
    expect(s.connection.isClosed).toBe(true)
  })

  it('is the connection the driver makes', async () => {
    const s = await setup()
    expect(s.connection).toBeInstanceOf(ClaudeConnection)
  })

  it('resolves defaultMode through SDK settings without spawning a query process', async () => {
    const s = await setup({ CLAUDE_CONFIG_DIR: '/home/ada/.claude-work' })
    expect(await s.connection.defaultMode?.('/repo')).toBe('default')
    expect(s.sdk.queries).toEqual([])
    expect(s.sdk.calls.find((call) => call.method === 'resolveSettings')?.args).toEqual([
      { cwd: '/repo', settingSources: ['user', 'project', 'local'] },
      '/home/ada/.claude-work',
    ])

    s.sdk.settings = { permissions: { defaultMode: 'acceptEdits' } }
    expect(await s.connection.defaultMode?.('/repo')).toBe('acceptEdits')
    expect(s.sdk.queries).toEqual([])
  })

  it('passes additionalDirectories and workspace context to SDK queries on new, resume, and fork', async () => {
    const { sdk, connection } = await setup()
    const extra = ['/code/kettu-cloud', '/code/kettu-ios']
    const workspace = '<kettu-workspace>\n- kettu (primary cwd): /repo\n</kettu-workspace>'

    const opened = await connection.newSession('/repo', {
      additionalDirectories: extra,
      workspace,
    })
    expect(sdk.last.options.additionalDirectories).toEqual(extra)
    expect(sdk.last.options.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: workspace,
    })

    await connection.closeSession(opened.sessionId)
    await connection.resumeSession(opened.sessionId, '/repo', {
      additionalDirectories: extra,
      workspace,
    })
    expect(sdk.last.options.additionalDirectories).toEqual(extra)

    await connection.forkSession(opened.sessionId, '/repo', {
      additionalDirectories: extra,
      workspace,
    })
    expect(sdk.last.options.additionalDirectories).toEqual(extra)

    // Bare hidden sample sessions receive neither additionalDirectories nor workspace instructions.
    await connection.newSession('/repo', {
      hidden: 'sample',
      additionalDirectories: extra,
      workspace,
    })
    expect(sdk.last.options.additionalDirectories).toBeUndefined()
    expect(sdk.last.options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' })
  })

  it('offers bypassPermissions as root only when IS_SANDBOX=1 is present in the session env', async () => {
    const originalGetuid = process.getuid
    const originalSandbox = process.env.IS_SANDBOX
    Object.defineProperty(process, 'getuid', {
      value: () => 0,
      configurable: true,
      writable: true,
    })
    delete process.env.IS_SANDBOX
    try {
      // Without IS_SANDBOX=1, root sessions hide Full access and reject bypassPermissions default.
      const plain = await setup()
      plain.sdk.settings = { permissions: { defaultMode: 'bypassPermissions' } }
      expect(plain.connection.offersFullAccess?.()).toBe(false)
      expect(await plain.connection.defaultMode?.('/repo')).toBe('default')
      const plainOpened = await plain.connection.newSession('/repo', {})
      expect(plainOpened.config[0]!.choices!.map((choice) => choice.value)).toEqual([
        'default',
        'acceptEdits',
        'plan',
        'auto',
      ])
      expect(plain.sdk.last.options.allowDangerouslySkipPermissions).toBe(false)
      expect(plain.sdk.last.options.permissionMode).toBe('default')

      // Non-"1" values still keep bypass disabled, matching Claude Code CLI's strict check.
      const nonStrict = await setup({ IS_SANDBOX: 'true' })
      expect(nonStrict.connection.offersFullAccess?.()).toBe(false)
      const nonStrictOpened = await nonStrict.connection.newSession('/repo', {})
      expect(nonStrictOpened.config[0]!.choices!.map((choice) => choice.value)).not.toContain(
        'bypassPermissions',
      )
      expect(nonStrict.sdk.last.options.allowDangerouslySkipPermissions).toBe(false)

      // With IS_SANDBOX=1 in the resolved agent env (even when absent from daemon process.env),
      // Full access is offered, passed to the SDK, and preserved in defaultMode.
      const sandboxed = await setup({ IS_SANDBOX: '1' })
      sandboxed.sdk.settings = { permissions: { defaultMode: 'bypassPermissions' } }
      expect(sandboxed.connection.offersFullAccess?.()).toBe(true)
      expect(await sandboxed.connection.defaultMode?.('/repo')).toBe('bypassPermissions')
      const sandboxedOpened = await sandboxed.connection.newSession('/repo', {})
      expect(sandboxedOpened.config[0]!.choices!.map((choice) => choice.value)).toEqual([
        'default',
        'acceptEdits',
        'plan',
        'auto',
        'bypassPermissions',
      ])
      expect(sandboxed.sdk.last.options.allowDangerouslySkipPermissions).toBe(true)
      expect(sandboxed.sdk.last.options.permissionMode).toBe('bypassPermissions')
      expect(sandboxed.sdk.last.options.env).toEqual(expect.objectContaining({ IS_SANDBOX: '1' }))
    } finally {
      if (originalGetuid === undefined) {
        delete (process as { getuid?: () => number }).getuid
      } else {
        Object.defineProperty(process, 'getuid', {
          value: originalGetuid,
          configurable: true,
          writable: true,
        })
      }
      if (originalSandbox === undefined) delete process.env.IS_SANDBOX
      else process.env.IS_SANDBOX = originalSandbox
    }
  })

  it('skips querying plan usage when readAccount identifies a custom model gateway', async () => {
    const s = await setup()
    s.sdk.account = { tokenSource: 'ANTHROPIC_AUTH_TOKEN', apiProvider: 'firstParty' }
    const limits = await s.connection.readLimits?.()
    expect(limits).toEqual([])
    expect(s.accounts.at(-1)).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
    expect(s.sdk.calls.map((call) => call.method)).not.toContain('usage')
  })

  it('names the model of a session on a provider, not the one the settings give its alias', async () => {
    const s = await setup()
    const gateway = 'gw/deepseek-v4.1-flash'
    s.sdk.settings = {
      env: { ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_DEFAULT_OPUS_MODEL: gateway },
      modelPicker: {
        replaceBuiltInOptions: true,
        options: [
          { model: gateway, label: 'DeepSeek V4.1 Flash' },
          { model: 'opus', label: 'DeepSeek V4.1 Flash (Opus)' },
        ],
      },
    }
    // Claude Code keeps the picker's labels wherever the environment points the aliases.
    const models = (opus: string) => [
      { value: gateway, resolvedModel: gateway, displayName: 'DeepSeek V4.1 Flash' },
      { value: 'opus', resolvedModel: opus, displayName: 'DeepSeek V4.1 Flash (Opus)' },
    ]
    const shown = async (opus: string, options: SessionOptions = {}) => {
      s.sdk.init = {
        ...s.sdk.init,
        models: models(opus).map((model) => ({ ...model, description: 'via the gateway' })),
      }
      const { config } = await s.connection.newSession('/repo', options)
      const model = config.find((option) => option.id === 'model')
      const chosen = model?.choices?.find((choice) => choice.value === model.value)
      const row = model?.choices?.find((choice) => choice.value === (chosen?.shownAs ?? 'opus'))
      return row?.name
    }
    const env = {
      ANTHROPIC_BASE_URL: 'https://provider.example',
      ANTHROPIC_AUTH_TOKEN: 'provider-key',
      ANTHROPIC_MODEL: 'gpt-6.3-astra',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'gpt-6.3-astra',
    }
    const providerLaunch = { env, claudeFlagEnv: env }
    expect(await shown('gpt-6.3-astra', { providerLaunch })).toBe('gpt-6.3-astra')
    // Back on the official account the alias is Claude's own again.
    expect(await shown('claude-opus-5-6', { officialProviderIsolation: true })).toBe('Opus 5.6')
    // Without either, the settings' own names hold.
    expect(await shown(gateway)).toBe('DeepSeek V4.1 Flash (Opus)')
  })

  it('names the model an alias runs on a provider when a variable in the settings names it', async () => {
    const s = await setup()
    const own = 'deepseek-v4.1-flash'
    const label = 'DeepSeek V4.1 Flash (Opus)'
    s.sdk.settings = {
      env: {
        ANTHROPIC_BASE_URL: 'https://gw.example',
        ANTHROPIC_DEFAULT_OPUS_MODEL: own,
        ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: label,
      },
    }
    const shown = async (resolvedModel: string, options: SessionOptions = {}) => {
      s.sdk.init = {
        ...s.sdk.init,
        // Claude Code keeps the variable's name wherever the environment points the alias.
        models: [
          { value: 'opus', resolvedModel, displayName: label, description: 'Custom Opus model' },
        ],
      }
      const { config } = await s.connection.newSession('/repo', options)
      const model = config.find((option) => option.id === 'model')
      return model?.choices?.find((choice) => choice.value === 'opus')?.name
    }
    const env = {
      ANTHROPIC_BASE_URL: 'https://provider.example',
      ANTHROPIC_AUTH_TOKEN: 'provider-key',
      ANTHROPIC_MODEL: 'kimi-k3.2-flash',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'kimi-k3.2-flash',
    }
    const providerLaunch = { env, claudeFlagEnv: env }
    expect(await shown('kimi-k3.2-flash', { providerLaunch })).toBe('kimi-k3.2-flash')
    expect(await shown('claude-opus-5-6', { officialProviderIsolation: true })).toBe('Opus 5.6')
    expect(await shown(own)).toBe(label)
  })

  it('reads the plan limits and account away from a session on a model provider', async () => {
    const s = await setup()
    const env = {
      ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'provider-key',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_MODEL: 'deepseek-chat',
    }
    await s.connection.newSession('/repo', { providerLaunch: { env, claudeFlagEnv: env } })
    const provider = s.sdk.queries.at(-1)!
    provider.accountInfo = async () => ({
      tokenSource: 'ANTHROPIC_AUTH_TOKEN',
      apiProvider: 'firstParty',
    })

    const limits = await s.connection.readLimits?.()

    expect(limits).not.toEqual([])
    expect(s.accounts.at(-1)).toEqual(expect.objectContaining({ kind: 'account' }))
    expect(provider.calls.map((call) => call.method)).not.toContain('usage')
  })

  it('selects the open session with the most recent API response when reading plan limits', async () => {
    const s = await setup()
    const resetIso = '2026-12-26T00:00:00.000Z'
    const first = await s.connection.newSession('/repo')
    const firstQuery = s.sdk.queries.at(-1)!
    firstQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 50, resets_at: resetIso },
      },
    })

    // First session receives an earlier turn reply and then stays idle.
    s.sdk.script = (query) => {
      query.running()
      query.emit(assistant(query, 'msg_first', [{ type: 'text', text: 'early' }]))
      query.finish({ result: 'early' })
    }
    await s.connection.prompt(first.sessionId, [{ type: 'text', text: 'first turn' }])

    // Second session is opened later and has a more recent reply (plus a fresh rate_limit_event).
    const second = await s.connection.newSession('/repo')
    const secondQuery = s.sdk.queries.at(-1)!
    secondQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 90, resets_at: resetIso },
      },
    })

    // Third session is opened even later but never receives an API response (cache is empty).
    await s.connection.newSession('/repo')
    const idleThirdQuery = s.sdk.queries.at(-1)!
    idleThirdQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({
      rate_limits_available: true,
      rate_limits: null,
    })

    // Before second replies, first is the most recently active session (50%).
    const firstRead = await s.connection.readLimits?.()
    expect(firstRead).toMatchObject([{ window: 'five_hour', usedPercent: 50 }])
    const firstAt = limitsResponseAt(firstRead!)
    expect(typeof firstAt).toBe('number')

    // Once second receives a reply, readLimits must query second (90%), not idle first or third.
    s.sdk.script = (query) => {
      query.running()
      query.emit(assistant(query, 'msg_second', [{ type: 'text', text: 'recent' }]))
      query.finish({ result: 'recent' })
    }
    await s.connection.prompt(second.sessionId, [{ type: 'text', text: 'second turn' }])

    const secondRead = await s.connection.readLimits?.()
    expect(secondRead).toMatchObject([{ window: 'five_hour', usedPercent: 90 }])
    expect(limitsResponseAt(secondRead!)).toBeGreaterThanOrEqual(firstAt!)

    // If first later receives a live rate_limit_event, first becomes the freshest session.
    firstQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 94, resets_at: resetIso },
      },
    })
    firstQuery.emit({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed_warning',
        rateLimitType: 'five_hour',
        utilization: 0.94,
        resetsAt: Date.parse(resetIso) / 1000,
      },
      session_id: first.sessionId,
    } as SdkMessage)
    await settle()

    expect(await s.connection.readLimits?.()).toMatchObject([
      { window: 'five_hour', usedPercent: 94 },
    ])

    // Without any open sessions, a temporary session's reading is tagged with a fresh timestamp.
    const fresh = await setup()
    const beforeTemp = Date.now()
    const tempRead = await fresh.connection.readLimits?.()
    expect(tempRead?.length).toBeGreaterThan(0)
    expect(limitsResponseAt(tempRead!)).toBeGreaterThanOrEqual(beforeTemp)

    // With { fresh: true }, readLimits bypasses open sessions and queries a temporary process.
    const queriesBeforeFresh = s.sdk.queries.length
    const freshRead = await s.connection.readLimits?.({ fresh: true })
    expect(s.sdk.queries.length).toBe(queriesBeforeFresh + 1)
    expect(freshRead).toBeDefined()
  })

  it('bounds claude auth logout with an AbortSignal timeout', async () => {
    let seenSignal: AbortSignal | undefined
    const s = await setup(
      {},
      {},
      {
        spawn: (options) => {
          const child = new FakeChild()
          if (options.args[0] === 'auth' && options.args[1] === 'logout') {
            seenSignal = options.signal
            queueMicrotask(() => child.emit('exit', 0))
          } else {
            queueMicrotask(() => child.emit('close', 0))
          }
          return child as never
        },
      },
    )
    await s.connection.logout()
    expect(seenSignal).toBeInstanceOf(AbortSignal)
  })

  it('classifies auth status fallback as gateway when user settings.json configures ANTHROPIC_AUTH_TOKEN', async () => {
    const configDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-claude-cfg-'))
    dirs.push(configDir)
    await writeFile(
      path.join(configDir, 'settings.json'),
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ANTHROPIC_AUTH_TOKEN: 'magpie-token' },
      }),
      'utf8',
    )
    const s = await setup(
      { CLAUDE_CONFIG_DIR: configDir },
      {},
      {
        spawn: (options) => {
          const child = new FakeChild()
          if (options.args[0] === 'auth' && options.args[1] === 'status') {
            queueMicrotask(() => {
              child.stdout.emit(
                'data',
                Buffer.from(
                  JSON.stringify({
                    loggedIn: true,
                    authMethod: 'oauth_token',
                    apiProvider: 'firstParty',
                    loginExpiresAt: null,
                  }),
                ),
              )
              child.emit('close', 0)
            })
          }
          return child as never
        },
      },
    )
    // Fail temporary query initialization so readLimits falls back to `claude auth status --json`.
    s.sdk.initError = () => new Error('temporary query failed')
    const limits = await s.connection.readLimits?.()
    expect(limits).toEqual([])
    expect(s.accounts.at(-1)).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
  })

  it('prefers third-party gateway configured in settings.local.json over stale SDK account info', async () => {
    const configDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-claude-local-cfg-'))
    dirs.push(configDir)
    await writeFile(
      path.join(configDir, 'settings.local.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://third-party.example.com',
          ANTHROPIC_AUTH_TOKEN: 'local-token',
        },
      }),
      'utf8',
    )
    const s = await setup({ CLAUDE_CONFIG_DIR: configDir })
    s.sdk.account = { apiProvider: 'firstParty', subscriptionType: 'max', email: 'old@example.com' }
    const limits = await s.connection.readLimits?.()
    expect(limits).toEqual([])
    expect(s.accounts.at(-1)).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
    expect(s.sdk.calls.map((call) => call.method)).not.toContain('usage')
  })

  it('classifies signed-out auth status fallback as gateway when only a custom ANTHROPIC_BASE_URL is configured', async () => {
    const configDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-claude-url-cfg-'))
    dirs.push(configDir)
    await writeFile(
      path.join(configDir, 'settings.json'),
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' },
      }),
      'utf8',
    )
    const s = await setup(
      { CLAUDE_CONFIG_DIR: configDir },
      {},
      {
        spawn: (options) => {
          const child = new FakeChild()
          if (options.args[0] === 'auth' && options.args[1] === 'status') {
            queueMicrotask(() => {
              child.stdout.emit(
                'data',
                Buffer.from(
                  JSON.stringify({
                    loggedIn: false,
                    authMethod: 'none',
                    apiProvider: 'firstParty',
                    loginExpiresAt: null,
                  }),
                ),
              )
              child.emit('close', 1)
            })
          }
          return child as never
        },
      },
    )
    s.sdk.initError = () => new Error('temporary query failed')
    const limits = await s.connection.readLimits?.()
    expect(limits).toEqual([])
    expect(s.accounts.at(-1)).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
  })

  it('serializes process.env.CLAUDE_CONFIG_DIR across concurrent ClaudeConnection instances (#6475)', async () => {
    const original = process.env.CLAUDE_CONFIG_DIR
    const dirA = '/tmp/claude-account-a'
    const dirB = '/tmp/claude-account-b'
    const sA = await setup({ CLAUDE_CONFIG_DIR: dirA })
    const sB = await setup({ CLAUDE_CONFIG_DIR: dirB })
    const sDefault = await setup({})

    let releaseA!: () => void
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    let releaseB!: () => void
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve
    })

    const timeline: string[] = []
    const observed: Record<string, (string | undefined)[]> = { A: [], B: [], default: [] }

    sA.sdk.listSessions = async () => {
      timeline.push('A:start')
      observed.A!.push(process.env.CLAUDE_CONFIG_DIR)
      await gateA
      observed.A!.push(process.env.CLAUDE_CONFIG_DIR)
      timeline.push('A:end')
      return []
    }
    sB.sdk.listSessions = async () => {
      timeline.push('B:start')
      observed.B!.push(process.env.CLAUDE_CONFIG_DIR)
      await gateB
      observed.B!.push(process.env.CLAUDE_CONFIG_DIR)
      timeline.push('B:end')
      throw new Error('simulated sdk failure')
    }
    sDefault.sdk.listSessions = async () => {
      timeline.push('default:start')
      observed.default!.push(process.env.CLAUDE_CONFIG_DIR)
      timeline.push('default:end')
      return []
    }

    delete process.env.CLAUDE_CONFIG_DIR
    try {
      const pA = sA.connection.listSessions('/repo', null)
      const pB = sB.connection.listSessions('/repo', null)
      const pDefault = sDefault.connection.listSessions('/repo', null)

      await Promise.resolve()
      await Promise.resolve()
      expect(timeline).toEqual(['A:start'])
      expect(process.env.CLAUDE_CONFIG_DIR).toBe(dirA)

      releaseA()
      await pA
      await Promise.resolve()
      await Promise.resolve()
      expect(timeline).toEqual(['A:start', 'A:end', 'B:start'])
      expect(process.env.CLAUDE_CONFIG_DIR).toBe(dirB)

      releaseB()
      await expect(pB).rejects.toThrow('simulated sdk failure')
      await pDefault

      expect(timeline).toEqual([
        'A:start',
        'A:end',
        'B:start',
        'B:end',
        'default:start',
        'default:end',
      ])
      expect(observed.A).toEqual([dirA, dirA])
      expect(observed.B).toEqual([dirB, dirB])
      expect(observed.default).toEqual([undefined])
      expect(process.env.CLAUDE_CONFIG_DIR).toBeUndefined()
    } finally {
      if (original === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = original
    }
  })

  it('aborts pending prompt when cancelled during ready() reopen or choice restoration without sending input (#6925)', async () => {
    const s = await setup()
    try {
      const opened = await s.connection.newSession('/repo')
      // Switch model so reopen must restore choices after `open(..., { resume: true })`.
      await s.connection.setConfigOption(opened.sessionId, 'model', 'haiku')
      expect(s.sdk.queries).toHaveLength(1)

      // End the initial query so the next prompt enters `ready()` -> `open(..., { resume: true })`.
      s.sdk.queries[0]!.close()
      await settle()

      // 1. Cancel while `initializationResult()` is in flight on the reopened query.
      let enteredInit!: () => void
      const initEntered = new Promise<void>((resolve) => {
        enteredInit = resolve
      })
      let releaseInit!: () => void
      const initGate = new Promise<void>((resolve) => {
        releaseInit = resolve
      })
      const origQuery = s.sdk.query.bind(s.sdk)
      let gateNextInit = true
      s.sdk.query = (args) => {
        const q = origQuery(args)
        if (gateNextInit) {
          gateNextInit = false
          const origInit = q.initializationResult.bind(q)
          q.initializationResult = async () => {
            enteredInit()
            await initGate
            return origInit()
          }
        }
        return q
      }

      const sentRefs: string[] = []
      const firstPrompt = s.connection.prompt(
        opened.sessionId,
        [{ type: 'text', text: 'cancelled during reopen' }],
        (ref) => sentRefs.push(ref),
      )
      await initEntered
      await s.connection.cancel(opened.sessionId)
      expect(await firstPrompt).toEqual({ stopReason: 'cancelled', tokens: null, models: [] })
      expect(sentRefs).toEqual([])

      // A follow-up prompt sent while the same reopen is still finishing shares it without spawning a duplicate.
      const followUp = s.connection.prompt(opened.sessionId, [
        { type: 'text', text: 'sent after reopen' },
      ])
      releaseInit()
      await vi.waitFor(() => expect(s.sdk.queries[1]?.inputs.length).toBe(1))
      expect(s.sdk.queries).toHaveLength(2)
      expect(s.sdk.queries[1]!.inputs).toHaveLength(1)
      expect(s.sdk.queries[1]!.inputs[0]!.message.content).toEqual([
        { type: 'text', text: 'sent after reopen' },
      ])
      s.sdk.queries[1]!.finish()
      expect((await followUp).stopReason).toBe('end_turn')

      // 2. Cancel during `restoreChoices()` after `open()` has already replaced the Session object in `this.sessions`.
      s.sdk.queries[1]!.close()
      await settle()
      let enteredRestore!: () => void
      const restoreEntered = new Promise<void>((resolve) => {
        enteredRestore = resolve
      })
      let releaseRestore!: () => void
      const restoreGate = new Promise<void>((resolve) => {
        releaseRestore = resolve
      })
      let gateNextRestore = true
      s.sdk.query = (args) => {
        const q = origQuery(args)
        if (gateNextRestore) {
          gateNextRestore = false
          const origSetModel = q.setModel.bind(q)
          q.setModel = async (model) => {
            enteredRestore()
            await restoreGate
            return origSetModel(model)
          }
        }
        return q
      }

      const secondCancel = s.connection.prompt(opened.sessionId, [
        { type: 'text', text: 'cancelled during restoreChoices' },
      ])
      await restoreEntered
      await s.connection.cancel(opened.sessionId)
      expect(await secondCancel).toEqual({ stopReason: 'cancelled', tokens: null, models: [] })

      releaseRestore()
      await settle()
      expect(s.sdk.queries).toHaveLength(3)
      expect(s.sdk.queries[2]!.inputs).toEqual([])
    } finally {
      s.connection.close()
    }
  })

  it('enforces workflow stepAllowedPaths in bypassPermissions and acceptEdits via PreToolUse and canUseTool (#8162)', async () => {
    if (process.getuid?.() === 0) return
    const s = await setup()
    try {
      const repo = await mkdtemp(path.join(os.tmpdir(), 'kettu-claude-step-paths-'))
      dirs.push(repo)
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

      // 1. Session with stepAllowedPaths in fullAccess (bypassPermissions) registers a PreToolUse
      //    matcher for file-mutating tools and never bypasses out-of-scope edits.
      const { sessionId } = await s.connection.newSession(repo, {
        fullAccess: true,
        stepAllowedPaths: ['docs/'],
      })
      const target = new Target()
      s.connection.register(sessionId, target)
      const query = s.sdk.last
      expect(query.options.permissionMode).toBe('bypassPermissions')
      const stepHookEntry = query.options.hooks?.PreToolUse?.find(
        (entry) => entry.matcher === '^(?:Write|Edit|MultiEdit|NotebookEdit)$',
      )
      expect(stepHookEntry).toBeDefined()
      const preToolUse = stepHookEntry!.hooks[0]!

      const runPreToolUse = (
        toolName: string,
        toolInput: Record<string, unknown>,
        toolUseId: string,
        agentId?: string,
      ) =>
        preToolUse(
          {
            hook_event_name: 'PreToolUse',
            session_id: sessionId,
            tool_name: toolName,
            tool_input: toolInput,
            tool_use_id: toolUseId,
            ...(agentId ? { agent_id: agentId } : {}),
          },
          toolUseId,
          { signal: new AbortController().signal },
        )

      // In-scope edit defers ({}) to Claude Code's native bypassPermissions mode with zero prompts.
      expect(
        await runPreToolUse('Edit', { file_path: path.join(repo, 'docs', 'readme.md') }, 'tu_in_1'),
      ).toEqual({})
      expect(target.asked).toHaveLength(0)

      // Out-of-scope edit intercepts in PreToolUse, prompts without allow-with-updates, and denies on reject.
      const outRejectPending = runPreToolUse(
        'Edit',
        { file_path: path.join(repo, 'src', 'outside.ts') },
        'tu_out_reject',
      )
      await settle()
      expect(target.asked).toHaveLength(1)
      expect(target.asked[0]!.request.options.some((o) => o.kind === 'allow_always')).toBe(false)
      target.asked[0]!.answer({ optionId: 'reject' })
      expect(await outRejectPending).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: REJECTED,
        },
      })

      // Out-of-scope edit approved once allows in PreToolUse and does not double-prompt on fallback canUseTool.
      const outAllowPending = runPreToolUse(
        'Write',
        { file_path: path.join(repo, 'src', 'outside.ts'), content: 'next' },
        'tu_out_allow',
      )
      await settle()
      expect(target.asked).toHaveLength(2)
      target.asked[1]!.answer({ optionId: 'allow-once' })
      expect(await outAllowPending).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
        },
      })
      expect(
        await query.options.canUseTool!(
          'Write',
          { file_path: path.join(repo, 'src', 'outside.ts'), content: 'next' },
          { signal: new AbortController().signal, toolUseID: 'tu_out_allow' },
        ),
      ).toEqual({
        behavior: 'allow',
        updatedInput: { file_path: path.join(repo, 'src', 'outside.ts'), content: 'next' },
        toolUseID: 'tu_out_allow',
      })
      expect(target.asked).toHaveLength(2)

      // Missing/unverifiable location and symlink escape fail closed and prompt.
      const emptyPending = runPreToolUse('Edit', {}, 'tu_empty')
      await settle()
      expect(target.asked).toHaveLength(3)
      target.asked[2]!.answer({ optionId: 'reject' })
      expect(await emptyPending).toMatchObject({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
      })

      const notebookPending = runPreToolUse(
        'NotebookEdit',
        { notebook_path: path.join(repo, 'src', 'analysis.ipynb') },
        'tu_nb',
      )
      await settle()
      expect(target.asked).toHaveLength(4)
      target.asked[3]!.answer({ optionId: 'reject' })
      expect(await notebookPending).toMatchObject({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
      })

      if (hasSymlink) {
        const symlinkPending = runPreToolUse(
          'Edit',
          { file_path: path.join(repo, 'docs', 'escape.ts') },
          'tu_symlink',
        )
        await settle()
        expect(target.asked).toHaveLength(5)
        target.asked[4]!.answer({ optionId: 'reject' })
        expect(await symlinkPending).toMatchObject({
          hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
        })
      }
      const askedBeforeDirect = target.asked.length

      // Direct canUseTool callback under bypassPermissions: in-scope Edit and Bash auto-allow,
      // while out-of-scope Edit routes through target.requestPermission instead of early-allowing.
      expect(
        await query.options.canUseTool!(
          'Edit',
          { file_path: path.join(repo, 'docs', 'readme.md') },
          { signal: new AbortController().signal, toolUseID: 'tu_direct_in' },
        ),
      ).toMatchObject({ behavior: 'allow', toolUseID: 'tu_direct_in' })
      expect(
        await query.options.canUseTool!(
          'Bash',
          { command: 'echo ok' },
          { signal: new AbortController().signal, toolUseID: 'tu_direct_bash' },
        ),
      ).toMatchObject({ behavior: 'allow', toolUseID: 'tu_direct_bash' })
      expect(target.asked).toHaveLength(askedBeforeDirect)

      const directOutPending = query.options.canUseTool!(
        'Edit',
        { file_path: path.join(repo, 'src', 'outside.ts') },
        {
          signal: new AbortController().signal,
          toolUseID: 'tu_direct_out',
          suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
        },
      )
      await settle()
      expect(target.asked).toHaveLength(askedBeforeDirect + 1)
      expect(target.asked.at(-1)!.request.options.some((o) => o.kind === 'allow_always')).toBe(
        false,
      )
      target.asked.at(-1)!.answer({ optionId: 'reject' })
      expect(await directOutPending).toMatchObject({ behavior: 'deny', toolUseID: 'tu_direct_out' })

      // Native subagent editing outside allowed_paths also prompts on the subagent target.
      const subTarget = new Target()
      const childId = 'agent-sub-step'
      s.connection.register(childId, subTarget)
      ;(s.connection as unknown as { children: Map<string, string> }).children.set(
        childId,
        sessionId,
      )
      const subPending = runPreToolUse(
        'MultiEdit',
        { file_path: path.join(repo, 'src', 'outside.ts'), edits: [] },
        'tu_sub_out',
        childId,
      )
      await settle()
      expect(subTarget.asked).toHaveLength(1)
      subTarget.asked[0]!.answer({ optionId: 'reject' })
      expect(await subPending).toMatchObject({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
      })

      // 2. Switching to acceptEdits still enforces stepAllowedPaths via PreToolUse.
      await s.connection.setConfigOption(sessionId, 'mode', 'acceptEdits')
      expect(
        await runPreToolUse(
          'Edit',
          { file_path: path.join(repo, 'docs', 'readme.md') },
          'tu_ae_in',
        ),
      ).toEqual({})
      const aeOutPending = runPreToolUse(
        'Edit',
        { file_path: path.join(repo, 'src', 'outside.ts') },
        'tu_ae_out',
      )
      await settle()
      expect(target.asked).toHaveLength(askedBeforeDirect + 2)
      target.asked.at(-1)!.answer({ optionId: 'reject' })
      expect(await aeOutPending).toMatchObject({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
      })

      // 3. In plan mode, PreToolUse defers ({}) so native plan mode keeps workspace edits blocked.
      await s.connection.setConfigOption(sessionId, 'mode', 'plan')
      expect(
        await runPreToolUse(
          'Edit',
          { file_path: path.join(repo, 'src', 'outside.ts') },
          'tu_plan_out',
        ),
      ).toEqual({})
      expect(target.asked).toHaveLength(askedBeforeDirect + 2)

      // 4. Without stepAllowedPaths, zero-prompt bypassPermissions behavior is 100% preserved.
      const unscoped = await s.connection.newSession(repo, { fullAccess: true })
      const unscopedTarget = new Target()
      s.connection.register(unscoped.sessionId, unscopedTarget)
      // Left are the hook that asks for options that write, and the one that shows a tool to plugins.
      expect(s.sdk.last.options.hooks?.PreToolUse).toEqual([
        { matcher: '^(?:Bash|PowerShell|Monitor)$', hooks: [expect.any(Function)] },
        { hooks: [expect.any(Function)] },
      ])
      expect(
        await s.sdk.last.options.canUseTool!(
          'Edit',
          { file_path: path.join(repo, 'src', 'outside.ts') },
          { signal: new AbortController().signal, toolUseID: 'tu_unscoped' },
        ),
      ).toMatchObject({ behavior: 'allow', toolUseID: 'tu_unscoped' })
      expect(unscopedTarget.asked).toHaveLength(0)
    } finally {
      s.connection.close()
    }
  })

  describe('steer guards and post-result settlement (#7651)', () => {
    it('settles a turn after postResultIdleMs when session_state_changed: idle never arrives and ignores requires_action while waiting', async () => {
      const s = await setup({}, {}, {}, { postResultIdleMs: 40 })
      const target = new Target()
      const { sessionId } = await s.connection.newSession('/repo')
      s.connection.register(sessionId, target)
      const resultOnly = (query: FakeQuery) =>
        ({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'Done',
          stop_reason: 'end_turn',
          terminal_reason: 'completed',
          total_cost_usd: 0.01,
          usage: { input_tokens: 10, output_tokens: 5 },
          modelUsage: {},
          session_id: query.sessionId,
        }) as SdkMessage
      try {
        // 1. Missing `idle` after a completed result settles cleanly once postResultIdleMs elapses.
        let query!: FakeQuery
        s.sdk.script = (q) => {
          query = q
          if (q.inputs.length === 1) {
            q.running()
            q.emit(assistant(q, 'msg_no_idle', [{ type: 'text', text: 'Done' }]), resultOnly(q))
          }
        }
        const first = await s.connection.prompt(sessionId, [{ type: 'text', text: 'First turn' }])
        expect(first.stopReason).toBe('end_turn')

        // 2. A subsequent prompt still runs cleanly even if a late `idle` from the prior turn
        // arrives before the new turn's `running` state.
        s.sdk.script = (q) => {
          q.emit({
            type: 'system',
            subtype: 'session_state_changed',
            state: 'idle',
            session_id: q.sessionId,
          } as SdkMessage)
          q.emit(assistant(q, 'msg_second', [{ type: 'text', text: 'Second done' }]), resultOnly(q))
        }
        const second = await s.connection.prompt(sessionId, [{ type: 'text', text: 'Second turn' }])
        expect(second.stopReason).toBe('end_turn')

        // 3. `requires_action` clears any pending post-result ceiling timer so an active approval
        // never auto-settles while waiting on the user.
        s.sdk.script = (q) => {
          q.running()
          q.emit(resultOnly(q))
        }
        const third = s.connection.prompt(sessionId, [{ type: 'text', text: 'Third turn' }])
        await settle()
        query.emit({
          type: 'system',
          subtype: 'session_state_changed',
          state: 'requires_action',
          session_id: query.sessionId,
        } as SdkMessage)
        let settledEarly = false
        void third.then(() => {
          settledEarly = true
        })
        await new Promise((resolve) => setTimeout(resolve, 90))
        expect(settledEarly).toBe(false)
        query.finish()
        await expect(third).resolves.toMatchObject({ stopReason: 'end_turn' })
      } finally {
        s.connection.close()
      }
    })

    it('returns promptRequired when steering during resultSettling, cancelled, or exited states, and settles cancel() immediately during resultSettling', async () => {
      const s = await setup({}, {}, {}, { postResultIdleMs: 5_000 })
      const target = new Target()
      const { sessionId } = await s.connection.newSession('/repo')
      s.connection.register(sessionId, target)
      try {
        let query!: FakeQuery
        s.sdk.script = (q) => {
          query = q
          if (q.inputs.length === 1) {
            q.running()
            q.emit({
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'First finished',
              stop_reason: 'end_turn',
              terminal_reason: 'completed',
              total_cost_usd: 0.01,
              usage: { input_tokens: 10, output_tokens: 5 },
              modelUsage: {},
              session_id: q.sessionId,
            } as SdkMessage)
          }
        }
        const first = s.connection.prompt(sessionId, [{ type: 'text', text: 'First' }])
        await settle()

        // Turn already received its final result and is waiting only for `idle`:
        // steer() must refuse without writing to stdin.
        expect(await s.connection.steer(sessionId, [{ type: 'text', text: 'Too late' }])).toBe(
          'promptRequired',
        )
        expect(query.inputs).toHaveLength(1)

        // cancel() while resultSettling settles immediately without waiting on interrupt/idle.
        let interruptCalled = false
        s.sdk.onInterrupt = () => {
          interruptCalled = true
        }
        await s.connection.cancel(sessionId)
        await expect(first).resolves.toMatchObject({ stopReason: 'cancelled' })
        expect(interruptCalled).toBe(false)

        // While a live turn is cancelling, steer() also returns promptRequired.
        s.sdk.script = (q) => {
          if (q.inputs.length === 2) q.running()
        }
        s.sdk.onInterrupt = () => {}
        const second = s.connection.prompt(sessionId, [{ type: 'text', text: 'Second' }])
        await settle()
        const cancelling = s.connection.cancel(sessionId)
        expect(await s.connection.steer(sessionId, [{ type: 'text', text: 'During cancel' }])).toBe(
          'promptRequired',
        )
        query.finish({ terminal_reason: 'aborted_streaming' })
        await cancelling
        await expect(second).resolves.toMatchObject({ stopReason: 'cancelled' })

        // Exited child process refuses steering without pushing to dead stdin.
        s.sdk.script = (q) => {
          if (q.inputs.length === 3) q.running()
        }
        const third = s.connection.prompt(sessionId, [{ type: 'text', text: 'Third' }])
        await settle()
        ;(query.process as FakeChild).exitCode = 1
        expect(await s.connection.steer(sessionId, [{ type: 'text', text: 'After exit' }])).toBe(
          'promptRequired',
        )
        query.finish()
        await expect(third).resolves.toMatchObject({ stopReason: 'end_turn' })
      } finally {
        s.connection.close()
      }
    })

    it('keeps a steered turn open across aborted_streaming + transient idle and pre-running aborts, with bounded idle fallback', async () => {
      const s = await setup({}, {}, {}, { steerIdleGraceMs: 50, postResultIdleMs: 5_000 })
      const target = new Target()
      const { sessionId } = await s.connection.newSession('/repo')
      s.connection.register(sessionId, target)
      try {
        // 1. Steer before `session_state_changed: running` (`!session.states` & `!session.busy`):
        // pre-steer aborted_streaming must not prematurely settle as cancelled.
        let query!: FakeQuery
        s.sdk.script = (q) => {
          query = q
        }
        const preRunningTurn = s.connection.prompt(sessionId, [{ type: 'text', text: 'Start' }])
        await settle()
        expect(await s.connection.steer(sessionId, [{ type: 'text', text: 'Steer early' }])).toBe(
          'injected',
        )
        await settle()
        query.emit({
          type: 'result',
          subtype: 'success',
          is_error: false,
          stop_reason: null,
          terminal_reason: 'aborted_streaming',
          total_cost_usd: 0,
          usage: {},
          modelUsage: {},
          session_id: query.sessionId,
        } as SdkMessage)
        await settle()
        query.emit(
          assistant(query, 'msg_steered_early', [{ type: 'text', text: 'Handled early steer' }]),
        )
        query.finish()
        await expect(preRunningTurn).resolves.toMatchObject({ stopReason: 'end_turn' })

        // 2. Steer during running turn where CLI emits aborted_streaming + transient `idle`
        // before starting the steered turn with `running` + final result.
        s.sdk.script = (q) => {
          if (q.inputs.length === 3) q.running()
        }
        const transientIdleTurn = s.connection.prompt(sessionId, [{ type: 'text', text: 'Work' }])
        await settle()
        expect(
          await s.connection.steer(sessionId, [{ type: 'text', text: 'Redirect mid-turn' }]),
        ).toBe('injected')
        await settle()
        query.emit(
          {
            type: 'result',
            subtype: 'success',
            is_error: false,
            stop_reason: null,
            terminal_reason: 'aborted_streaming',
            total_cost_usd: 0,
            usage: {},
            modelUsage: {},
            session_id: query.sessionId,
          } as SdkMessage,
          {
            type: 'system',
            subtype: 'session_state_changed',
            state: 'idle',
            session_id: query.sessionId,
          } as SdkMessage,
        )
        await settle()
        query.running()
        query.emit(
          assistant(query, 'msg_steered_after_idle', [{ type: 'text', text: 'Applied redirect' }]),
        )
        query.finish()
        await expect(transientIdleTurn).resolves.toMatchObject({ stopReason: 'end_turn' })

        // 3. If transient `idle` arrives after aborted_streaming and the CLI never starts the
        // steered segment, steerIdleGraceMs settles cleanly instead of hanging forever.
        s.sdk.script = (q) => {
          if (q.inputs.length === 5) q.running()
        }
        const droppedSteerTurn = s.connection.prompt(sessionId, [{ type: 'text', text: 'Run' }])
        await settle()
        expect(await s.connection.steer(sessionId, [{ type: 'text', text: 'Dropped steer' }])).toBe(
          'injected',
        )
        await settle()
        query.emit(
          {
            type: 'result',
            subtype: 'success',
            is_error: false,
            stop_reason: null,
            terminal_reason: 'aborted_streaming',
            total_cost_usd: 0,
            usage: {},
            modelUsage: {},
            session_id: query.sessionId,
          } as SdkMessage,
          {
            type: 'system',
            subtype: 'session_state_changed',
            state: 'idle',
            session_id: query.sessionId,
          } as SdkMessage,
        )
        await expect(droppedSteerTurn).resolves.toMatchObject({ stopReason: 'cancelled' })
      } finally {
        s.connection.close()
      }
    })

    it('waits for an injected steer when Turn 1 finishes with a user_message_uuid excluding the steer', async () => {
      const s = await setup({}, {}, {}, { steerIdleGraceMs: 5_000, postResultIdleMs: 5_000 })
      const target = new Target()
      const { sessionId } = await s.connection.newSession('/repo')
      s.connection.register(sessionId, target)
      try {
        let query!: FakeQuery
        s.sdk.script = (q) => {
          query = q
          if (q.inputs.length === 1) q.running()
        }
        const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'Original task' }])
        await settle()
        const promptUuid = query.inputs[0]!.uuid

        expect(
          await s.connection.steer(sessionId, [{ type: 'text', text: 'Extra requirement' }]),
        ).toBe('injected')
        await settle()
        const steerUuid = query.inputs[1]!.uuid

        // Turn 1 had already finished before CLI read the steer from stdin:
        // its result carries only promptUuid, followed by Turn 1's `idle`.
        let settledBeforeSteer = false
        void turn.then(() => {
          settledBeforeSteer = true
        })
        query.finish({
          result: 'Original done',
          user_message_uuid: promptUuid,
          user_message_uuids: [promptUuid],
        })
        await settle()
        expect(settledBeforeSteer).toBe(false)

        // CLI now picks up the steered message from stdin and completes it.
        query.running()
        query.emit(
          {
            type: 'user',
            message: { role: 'user', content: [{ type: 'text', text: 'Extra requirement' }] },
            parent_tool_use_id: null,
            isReplay: true,
            uuid: steerUuid,
            session_id: query.sessionId,
          } as SdkMessage,
          assistant(query, 'msg_steer_reply', [{ type: 'text', text: 'Handled extra' }]),
        )
        query.finish({
          result: 'Handled extra',
          user_message_uuid: steerUuid,
          user_message_uuids: [steerUuid],
        })
        await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
      } finally {
        s.connection.close()
      }
    })

    it('keeps a prompt joining a settling agentTurn open until the joined prompt finishes', async () => {
      const s = await setup({}, {}, {}, { steerIdleGraceMs: 5_000, postResultIdleMs: 5_000 })
      const target = new Target()
      const { sessionId } = await s.connection.newSession('/repo')
      s.connection.register(sessionId, target)
      try {
        await s.connection.prompt(sessionId, [{ type: 'text', text: 'Kick off' }])
        const query = s.sdk.last

        // Agent starts a wakeup turn and emits its result without `idle` yet.
        query.running()
        query.emit({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'Wakeup done',
          stop_reason: 'end_turn',
          terminal_reason: 'completed',
          total_cost_usd: 0,
          usage: {},
          modelUsage: {},
          session_id: query.sessionId,
        } as SdkMessage)
        await settle()

        s.sdk.script = () => {}
        const joined = s.connection.prompt(sessionId, [{ type: 'text', text: 'Follow up' }])
        await settle()
        const joinedUuid = query.inputs.at(-1)!.uuid

        let settledOnAgentIdle = false
        void joined.then(() => {
          settledOnAgentIdle = true
        })
        // The agentTurn's imminent `idle` must not settle the joined prompt prematurely.
        query.emit({
          type: 'system',
          subtype: 'session_state_changed',
          state: 'idle',
          session_id: query.sessionId,
        } as SdkMessage)
        await settle()
        expect(settledOnAgentIdle).toBe(false)

        query.running()
        query.emit(assistant(query, 'msg_joined_reply', [{ type: 'text', text: 'Follow up done' }]))
        query.finish({
          result: 'Follow up done',
          user_message_uuid: joinedUuid,
          user_message_uuids: [joinedUuid],
        })
        await expect(joined).resolves.toMatchObject({ stopReason: 'end_turn' })
      } finally {
        s.connection.close()
      }
    })

    it('emits roundResumed when a background task finishes mid-reply and the next round starts without idle', async () => {
      const s = await setup({}, {}, {}, { postResultIdleMs: 5_000 })
      const target = new Target()
      const { sessionId } = await s.connection.newSession('/repo')
      s.connection.register(sessionId, target)
      const system = (query: FakeQuery, fields: Record<string, unknown>) =>
        ({ type: 'system', session_id: query.sessionId, ...fields }) as SdkMessage
      try {
        let query!: FakeQuery
        s.sdk.script = (q) => {
          query = q
          q.running()
        }
        const turn = s.connection.prompt(sessionId, [
          { type: 'text', text: 'Run check and report' },
        ])
        await settle()

        // Background shell finishes before the report and result arrive, so holdsIdleBack() is false
        // when the first result lands and the turn enters resultSettling.
        query.emit(
          system(query, {
            subtype: 'task_started',
            task_id: 'sh-1',
            description: 'Check',
            task_type: 'local_bash',
            is_backgrounded: true,
          }),
          system(query, {
            subtype: 'background_tasks_changed',
            tasks: [{ task_id: 'sh-1', task_type: 'local_bash', description: 'Check' }],
          }),
          system(query, {
            subtype: 'task_notification',
            task_id: 'sh-1',
            status: 'completed',
            summary: 'checked',
            output_file: '',
          }),
          system(query, { subtype: 'background_tasks_changed', tasks: [] }),
          assistant(query, 'msg_report', [{ type: 'text', text: 'Full report for the user.' }]),
          {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'Full report for the user.',
            stop_reason: 'end_turn',
            terminal_reason: 'completed',
            total_cost_usd: 0.01,
            usage: { input_tokens: 10, output_tokens: 20 },
            modelUsage: {},
            session_id: query.sessionId,
          } as SdkMessage,
        )
        await settle()

        // Claude Code immediately starts the follow-up round with system/init and no idle in between.
        query.emit(
          system(query, { subtype: 'init', claude_code_version: '2.1.358' }),
          assistant(query, 'msg_followup', [
            { type: 'thinking', thinking: 'Checking background result' },
            { type: 'text', text: 'Background check also finished.' },
          ]),
        )
        query.finish({ result: 'Background check also finished.' })
        await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })

        const resumed = target.effects.filter((effect) => effect.kind === 'roundResumed')
        expect(resumed).toEqual([{ kind: 'roundResumed' }])
      } finally {
        s.connection.close()
      }
    })

    it('emits roundResumed on a completed pre-steer result, but not on an aborted one', async () => {
      const s = await setup({}, {}, {}, { steerIdleGraceMs: 5_000, postResultIdleMs: 5_000 })
      const target = new Target()
      const { sessionId } = await s.connection.newSession('/repo')
      s.connection.register(sessionId, target)
      try {
        let query!: FakeQuery
        s.sdk.script = (q) => {
          query = q
          if (q.inputs.length === 1) q.running()
        }
        const turn1 = s.connection.prompt(sessionId, [{ type: 'text', text: 'Question 1' }])
        await settle()
        const promptUuid = query.inputs[0]!.uuid

        expect(
          await s.connection.steer(sessionId, [{ type: 'text', text: 'Child finished' }], {
            betweenSteps: true,
          }),
        ).toBe('injected')
        await settle()
        const steerUuid = query.inputs[1]!.uuid

        // Round 1 finishes its reply cleanly before Claude Code consumes the queued steer.
        query.emit(assistant(query, 'msg_r1', [{ type: 'text', text: 'Complete answer 1.' }]))
        query.finish({
          result: 'Complete answer 1.',
          user_message_uuid: promptUuid,
          user_message_uuids: [promptUuid],
        })
        await settle()
        expect(target.effects.filter((effect) => effect.kind === 'roundResumed')).toEqual([
          { kind: 'roundResumed', background: false },
        ])

        query.running()
        query.emit(
          {
            type: 'user',
            message: { role: 'user', content: [{ type: 'text', text: 'Child finished' }] },
            parent_tool_use_id: null,
            isReplay: true,
            uuid: steerUuid,
            session_id: query.sessionId,
          } as SdkMessage,
          assistant(query, 'msg_r2', [{ type: 'text', text: 'Handled child.' }]),
        )
        query.finish({
          result: 'Handled child.',
          user_message_uuid: steerUuid,
          user_message_uuids: [steerUuid],
        })
        await expect(turn1).resolves.toMatchObject({ stopReason: 'end_turn' })

        // An aborted pre-steer segment must not emit roundResumed.
        target.effects.length = 0
        s.sdk.script = (q) => {
          if (q.inputs.length === 3) q.running()
        }
        const turn2 = s.connection.prompt(sessionId, [{ type: 'text', text: 'Question 2' }])
        await settle()
        expect(await s.connection.steer(sessionId, [{ type: 'text', text: 'Interrupt' }])).toBe(
          'injected',
        )
        await settle()
        query.emit({
          type: 'result',
          subtype: 'success',
          is_error: false,
          stop_reason: null,
          terminal_reason: 'aborted_streaming',
          total_cost_usd: 0,
          usage: {},
          modelUsage: {},
          session_id: query.sessionId,
        } as SdkMessage)
        await settle()
        expect(target.effects.filter((effect) => effect.kind === 'roundResumed')).toEqual([])
        query.emit(assistant(query, 'msg_r3', [{ type: 'text', text: 'Redirected.' }]))
        query.finish()
        await expect(turn2).resolves.toMatchObject({ stopReason: 'end_turn' })
      } finally {
        s.connection.close()
      }
    })

    it.each(['aborted_streaming', 'aborted_tools'] as const)(
      'cancels open non-background tools when %s interrupts a steered turn while keeping active background calls open (#12998)',
      async (abortReason) => {
        const s = await setup({}, {}, {}, { steerIdleGraceMs: 5_000, postResultIdleMs: 5_000 })
        const target = new Target()
        const { sessionId } = await s.connection.newSession('/repo')
        s.connection.register(sessionId, target)
        try {
          let query!: FakeQuery
          s.sdk.script = (q) => {
            query = q
            if (q.inputs.length === 1) q.running()
          }
          const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'Run command' }])
          await settle()

          // Start a backgrounded tool call (listed in session.background as running), an
          // in_progress foreground tool call, and a still-streaming Bash tool call whose input
          // never finishes before the steer aborts.
          query.emit(
            assistant(query, 'msg_bg', [
              { type: 'tool_use', id: 'tu-bg', name: 'Bash', input: { command: 'sleep 60' } },
              { type: 'tool_use', id: 'tu-run', name: 'Read', input: { file_path: '/repo/a.ts' } },
            ]),
            {
              type: 'system',
              subtype: 'task_started',
              task_id: 'task-bg-1',
              tool_use_id: 'tu-bg',
              description: 'sleep 60',
              task_type: 'local_bash',
              is_backgrounded: true,
              session_id: query.sessionId,
            } as SdkMessage,
            stream(query, { type: 'message_start', message: { id: 'msg_stream_tool' } }),
            stream(query, {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: 'tu-pending', name: 'Bash', input: {} },
            }),
          )
          await settle()

          // Move tu-bg and tu-run to in_progress and mark tu-bg as running in session.background.
          target.apply({
            patches: [
              { op: 'entry.update', id: 't:tu-bg', changes: { status: 'in_progress' } },
              { op: 'entry.update', id: 't:tu-run', changes: { status: 'in_progress' } },
              {
                op: 'session.update',
                changes: {
                  background: [
                    {
                      id: 'task-bg-1',
                      kind: 'shell',
                      title: 'sleep 60',
                      status: 'running',
                      startedAt: 1_000,
                      endedAt: null,
                      summary: null,
                      entryId: 't:tu-bg',
                    },
                  ],
                },
              },
            ],
            effects: [],
          })
          expect(target.entry('t:tu-bg')).toMatchObject({ kind: 'tool', status: 'in_progress' })
          expect(target.entry('t:tu-run')).toMatchObject({ kind: 'tool', status: 'in_progress' })
          expect(target.entry('t:tu-pending')).toMatchObject({ kind: 'tool', status: 'pending' })

          expect(await s.connection.steer(sessionId, [{ type: 'text', text: 'Stop that' }])).toBe(
            'injected',
          )
          await settle()

          query.emit({
            type: 'result',
            subtype: 'success',
            is_error: false,
            stop_reason: null,
            terminal_reason: abortReason,
            total_cost_usd: 0,
            usage: {},
            modelUsage: {},
            session_id: query.sessionId,
          } as SdkMessage)
          await settle()

          expect(target.entry('t:tu-pending')).toMatchObject({ kind: 'tool', status: 'cancelled' })
          expect(target.entry('t:tu-run')).toMatchObject({ kind: 'tool', status: 'cancelled' })
          expect(target.entry('t:tu-bg')).toMatchObject({ kind: 'tool', status: 'in_progress' })

          query.emit(assistant(query, 'msg_after', [{ type: 'text', text: 'Redirected.' }]))
          query.finish()
          await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
        } finally {
          s.connection.close()
        }
      },
    )

    it.each(['aborted_tools', 'aborted_streaming'] as const)(
      'drains reported steer UUIDs on %s so double-steer with an active background task finishes without stalling (#12920)',
      async (abortReason) => {
        const s = await setup({}, {}, {}, { steerIdleGraceMs: 5_000, postResultIdleMs: 5_000 })
        const target = new Target()
        const { sessionId } = await s.connection.newSession('/repo')
        s.connection.register(sessionId, target)
        const system = (query: FakeQuery, fields: Record<string, unknown>) =>
          ({ type: 'system', session_id: query.sessionId, ...fields }) as SdkMessage
        try {
          let query!: FakeQuery
          s.sdk.script = (q) => {
            query = q
            if (q.inputs.length === 1) q.running()
          }
          const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'Start work' }])
          await settle()
          const promptUuid = query.inputs[0]!.uuid

          // Active background task keeps Claude Code from emitting `session_state_changed: idle`
          // (`holdsIdleBack() === true`), so the turn must settle directly on the final `result`.
          query.emit(
            system(query, {
              subtype: 'task_started',
              task_id: 'bg-wf-1',
              description: 'Background workflow',
              task_type: 'local_agent',
              is_backgrounded: true,
            }),
            system(query, {
              subtype: 'background_tasks_changed',
              tasks: [
                {
                  task_id: 'bg-wf-1',
                  task_type: 'local_agent',
                  description: 'Background workflow',
                },
              ],
            }),
          )
          await settle()

          let settled = false
          void turn.then(() => {
            settled = true
          })

          // Steer 1 interrupts the initial prompt segment.
          expect(await s.connection.steer(sessionId, [{ type: 'text', text: 'Steer 1' }])).toBe(
            'injected',
          )
          await settle()
          const steer1Uuid = query.inputs[1]!.uuid

          query.emit({
            type: 'result',
            subtype: 'success',
            is_error: false,
            stop_reason: null,
            terminal_reason: abortReason,
            user_message_uuid: promptUuid,
            user_message_uuids: [promptUuid],
            total_cost_usd: 0,
            usage: {},
            modelUsage: {},
            session_id: query.sessionId,
          } as SdkMessage)
          await settle()
          expect(settled).toBe(false)

          // Steer 2 interrupts the segment handling Steer 1; Claude Code reports steer1Uuid ONLY
          // on this aborted result. Deleting steer1Uuid must keep the turn open for steer2Uuid
          // without leaving steer1Uuid stranded in `pendingSteers`.
          expect(await s.connection.steer(sessionId, [{ type: 'text', text: 'Steer 2' }])).toBe(
            'injected',
          )
          await settle()
          const steer2Uuid = query.inputs[2]!.uuid

          query.emit({
            type: 'result',
            subtype: 'success',
            is_error: false,
            stop_reason: null,
            terminal_reason: abortReason,
            user_message_uuid: steer1Uuid,
            user_message_uuids: [steer1Uuid],
            total_cost_usd: 0,
            usage: {},
            modelUsage: {},
            session_id: query.sessionId,
          } as SdkMessage)
          await settle()
          expect(settled).toBe(false)

          // Steer 2 completes while the background task is still running (no `idle` frame emitted).
          query.emit(
            assistant(query, 'msg_steer2_final', [{ type: 'text', text: 'Handled steer 2.' }]),
            {
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'Handled steer 2.',
              stop_reason: 'end_turn',
              terminal_reason: 'completed',
              user_message_uuid: steer2Uuid,
              user_message_uuids: [steer2Uuid],
              total_cost_usd: 0,
              usage: {},
              modelUsage: {},
              session_id: query.sessionId,
            } as SdkMessage,
          )
          await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
        } finally {
          s.connection.close()
        }
      },
    )

    it('keeps pending steers when an aborted result omits user_message_uuids on older CLIs (#12920)', async () => {
      const s = await setup({}, {}, {}, { steerIdleGraceMs: 5_000, postResultIdleMs: 5_000 })
      const target = new Target()
      const { sessionId } = await s.connection.newSession('/repo')
      s.connection.register(sessionId, target)
      try {
        let query!: FakeQuery
        s.sdk.script = (q) => {
          query = q
          if (q.inputs.length === 1) q.running()
        }
        const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'Run tools' }])
        await settle()
        expect(await s.connection.steer(sessionId, [{ type: 'text', text: 'Change plan' }])).toBe(
          'injected',
        )
        await settle()

        let settled = false
        void turn.then(() => {
          settled = true
        })
        query.emit({
          type: 'result',
          subtype: 'success',
          is_error: false,
          stop_reason: null,
          terminal_reason: 'aborted_tools',
          total_cost_usd: 0,
          usage: {},
          modelUsage: {},
          session_id: query.sessionId,
        } as SdkMessage)
        await settle()
        expect(settled).toBe(false)

        query.emit(assistant(query, 'msg_after_abort', [{ type: 'text', text: 'Updated plan.' }]))
        query.finish({ result: 'Updated plan.' })
        await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
      } finally {
        s.connection.close()
      }
    })

    it('routes hidden sessions to the selected provider HTTP endpoint instead of agent settings.json (#11646)', async () => {
      interface SeenRequest {
        path: string
        auth: string | undefined
        model: string | undefined
      }
      const startEndpoint = async () => {
        const seen: SeenRequest[] = []
        const server: Server = createServer((req, res) => {
          const chunks: Buffer[] = []
          req.on('data', (chunk: Buffer) => chunks.push(chunk))
          req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
              model?: string
            }
            seen.push({
              path: req.url ?? '',
              auth: req.headers.authorization,
              model: body.model,
            })
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify({ ok: true, model: body.model }))
          })
        })
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
        const { port } = server.address() as AddressInfo
        return {
          url: `http://127.0.0.1:${port}`,
          seen,
          close: () => new Promise<void>((resolve) => server.close(() => resolve())),
        }
      }

      const agentEndpoint = await startEndpoint()
      const providerEndpoint = await startEndpoint()
      const s = await setup()
      try {
        s.sdk.settings = {
          apiKeyHelper: '/fake/agent-key-helper',
          model: 'model-a',
          env: {
            ANTHROPIC_BASE_URL: agentEndpoint.url,
            ANTHROPIC_AUTH_TOKEN: 'fake-agent-token',
            ANTHROPIC_MODEL: 'model-a',
            ANTHROPIC_SMALL_FAST_MODEL: 'model-a',
            CLAUDE_CODE_EFFORT_LEVEL: 'max',
            HTTPS_PROXY: 'http://127.0.0.1:7890',
          },
        }
        const providerEnv = {
          ANTHROPIC_BASE_URL: providerEndpoint.url,
          ANTHROPIC_AUTH_TOKEN: 'fake-provider-token',
          ANTHROPIC_API_KEY: '',
          ANTHROPIC_MODEL: 'model-b',
          ANTHROPIC_SMALL_FAST_MODEL: 'model-b',
        }
        const providerLaunch = { env: providerEnv, claudeFlagEnv: providerEnv }

        // Emulate Claude Code's precedence: --settings `env` overrides process env, and --settings
        // `model` overrides ANTHROPIC_MODEL, then send a real HTTP request to the resolved endpoint.
        s.sdk.script = (query) => {
          const flagSettings = query.flagSettings ?? {}
          const flagEnv =
            typeof flagSettings.env === 'object' && flagSettings.env !== null
              ? (flagSettings.env as Record<string, string>)
              : {}
          const mergedEnv = { ...(query.options.env ?? {}), ...flagEnv }
          const baseUrl = mergedEnv.ANTHROPIC_BASE_URL ?? agentEndpoint.url
          const token = mergedEnv.ANTHROPIC_AUTH_TOKEN ?? ''
          const model =
            (typeof flagSettings.model === 'string' && flagSettings.model) ||
            mergedEnv.ANTHROPIC_MODEL ||
            'model-a'
          void fetch(`${baseUrl}/v1/messages`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({ model }),
          }).then(
            () => {
              query.emit(assistant(query, `msg_${model}`, [{ type: 'text', text: model }]))
              query.finish({ result: model })
            },
            (err) => {
              query.finish({ is_error: true, result: String(err) })
            },
          )
        }

        // 1. Hidden `titles` and `sample` sessions with a selected provider must hit the provider endpoint.
        for (const hidden of ['titles', 'sample'] as const) {
          agentEndpoint.seen.length = 0
          providerEndpoint.seen.length = 0
          const { sessionId } = await s.connection.newSession('/repo', { hidden, providerLaunch })
          expect(s.sdk.last.flagSettings).toMatchObject({
            apiKeyHelper: '',
            model: 'model-b',
            env: {
              ...providerEnv,
              CLAUDE_CODE_EFFORT_LEVEL: '',
              HTTPS_PROXY: 'http://127.0.0.1:7890',
            },
          })
          await s.connection.prompt(sessionId, [{ type: 'text', text: 'Translate this.' }])
          await s.connection.removeHidden(sessionId, () => {})
          expect(agentEndpoint.seen, `hidden=${hidden} hit agent endpoint`).toEqual([])
          expect(providerEndpoint.seen, `hidden=${hidden} provider request`).toEqual([
            { path: '/v1/messages', auth: 'Bearer fake-provider-token', model: 'model-b' },
          ])
        }

        // 2. Without a selected provider, hidden sessions continue using the agent's own settings.json.
        agentEndpoint.seen.length = 0
        providerEndpoint.seen.length = 0
        const { sessionId: ownHiddenId } = await s.connection.newSession('/repo', {
          hidden: 'titles',
        })
        await s.connection.prompt(ownHiddenId, [{ type: 'text', text: 'Use own gateway.' }])
        await s.connection.removeHidden(ownHiddenId, () => {})
        expect(providerEndpoint.seen).toEqual([])
        expect(agentEndpoint.seen).toEqual([
          { path: '/v1/messages', auth: 'Bearer fake-agent-token', model: 'model-a' },
        ])

        // 3. Normal visible sessions keep their behavior (provider overrides when selected, own settings otherwise).
        agentEndpoint.seen.length = 0
        providerEndpoint.seen.length = 0
        const { sessionId: visibleProviderId } = await s.connection.newSession('/repo', {
          providerLaunch,
        })
        await s.connection.prompt(visibleProviderId, [{ type: 'text', text: 'Visible provider.' }])
        expect(agentEndpoint.seen).toEqual([])
        expect(providerEndpoint.seen).toEqual([
          { path: '/v1/messages', auth: 'Bearer fake-provider-token', model: 'model-b' },
        ])

        agentEndpoint.seen.length = 0
        providerEndpoint.seen.length = 0
        await s.connection.newSession('/repo', {})
        expect(s.sdk.last.flagSettings).toEqual(OWN_FLAGS)
      } finally {
        s.connection.close()
        await Promise.all([agentEndpoint.close(), providerEndpoint.close()])
      }
    })
  })

  it('isolates plugin permission preflights from live turn scope for rowless tools after a thought', async () => {
    const s = await setup()
    const { sessionId } = await s.connection.newSession('/repo', {
      mcpServers: [
        {
          type: 'http',
          name: 'kettu',
          url: 'http://127.0.0.1:9/mcp',
          headers: [],
          autoAllow: ['set_plan'],
        },
      ],
    })
    const query = s.sdk.last
    const preToolUse = query.options.hooks?.PreToolUse?.[0]?.hooks[0]
    expect(preToolUse).toBeTypeOf('function')

    const base = new Target()
    let deny = false
    const target: SessionTarget = Object.assign(base, {
      hasPermissionPlugins: () => true,
      checkPermissionPlugin: async (request: PermissionRequest) => {
        if (!deny) return null
        base.apply(request.output)
        return { optionId: 'reject', note: 'blocked' }
      },
    })
    s.connection.register(sessionId, target)

    // 1. Whole non-streamed assistant message arrives with a thought and rowless set_plan.
    //    PreToolUse plugin check returns null (allow) and must not strip scope.thoughts or pollute scope.claimed/tools.
    base.now = 1_000
    s.sdk.script = (q) => q.running()
    const turn = s.connection.prompt(sessionId, [{ type: 'text', text: 'plan it' }])
    query.emit({
      type: 'assistant',
      message: {
        id: 'm-whole',
        content: [
          { type: 'thinking', thinking: 'Whole thought' },
          { type: 'tool_use', id: 'tu-plan-1', name: 'mcp__kettu__set_plan', input: { steps: [] } },
        ],
      },
    } as SdkMessage)
    await vi.waitFor(() => expect(base.entries()).toHaveLength(1))
    expect(base.entries()[0]).toMatchObject({ kind: 'thought', id: 'm:m-whole', streaming: true })
    expect(base.context().scope.thoughts.get('m:m-whole')).toBe(1_000)

    base.now = 1_300
    expect(
      await preToolUse!(
        {
          hook_event_name: 'PreToolUse',
          session_id: sessionId,
          tool_name: 'mcp__kettu__set_plan',
          tool_input: { steps: [] },
          tool_use_id: 'tu-plan-1',
        },
        'tu-plan-1',
        { signal: new AbortController().signal },
      ),
    ).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    })
    // Live scope still tracks the open thought and did not claim the rowless tool call.
    expect(base.context().scope.thoughts.get('m:m-whole')).toBe(1_000)
    expect(base.context().scope.tools.has('tu-plan-1')).toBe(false)
    expect(base.context().scope.claimed.has('t:tu-plan-1')).toBe(false)

    // Same isolation when canUseTool runs a plugin check for a rowless tool directly.
    expect(
      await query.options.canUseTool!(
        'mcp__kettu__set_plan',
        { steps: [] },
        { signal: new AbortController().signal, toolUseID: 'tu-plan-2' },
      ),
    ).toMatchObject({ behavior: 'allow', toolUseID: 'tu-plan-2' })
    expect(base.context().scope.thoughts.get('m:m-whole')).toBe(1_000)
    expect(base.context().scope.tools.has('tu-plan-2')).toBe(false)
    expect(base.context().scope.claimed.has('t:tu-plan-2')).toBe(false)

    // When the next visible tool arrives, closeThoughts settles the thought with its real duration.
    base.now = 1_800
    query.emit({
      type: 'assistant',
      message: {
        id: 'm-next',
        content: [{ type: 'tool_use', id: 'tu-bash', name: 'Bash', input: { command: 'ls' } }],
      },
    } as SdkMessage)
    await vi.waitFor(() => expect(base.entries()).toHaveLength(2))
    expect(base.entries()[0]).toMatchObject({
      kind: 'thought',
      id: 'm:m-whole',
      streaming: false,
      durationMs: 800,
    })

    // 2. When a plugin denies a rowless tool after an open thought, applying request.output closes
    //    the thought once and a later visible entry must not overwrite its recorded durationMs.
    base.now = 2_000
    query.emit({
      type: 'assistant',
      message: {
        id: 'm-denied',
        content: [
          { type: 'thinking', thinking: 'Before denial' },
          { type: 'tool_use', id: 'tu-plan-3', name: 'mcp__kettu__set_plan', input: { steps: [] } },
        ],
      },
    } as SdkMessage)
    await vi.waitFor(() => expect(base.entry('m:m-denied')).toBeDefined())

    base.now = 2_400
    deny = true
    expect(
      await preToolUse!(
        {
          hook_event_name: 'PreToolUse',
          session_id: sessionId,
          tool_name: 'mcp__kettu__set_plan',
          tool_input: { steps: [] },
          tool_use_id: 'tu-plan-3',
        },
        'tu-plan-3',
        { signal: new AbortController().signal },
      ),
    ).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    })
    expect(base.entry('m:m-denied')).toMatchObject({
      kind: 'thought',
      streaming: false,
      durationMs: 400,
    })

    base.now = 5_000
    query.emit({
      type: 'assistant',
      message: {
        id: 'm-after-deny',
        content: [{ type: 'text', text: 'Handled' }],
      },
    } as SdkMessage)
    await vi.waitFor(() => expect(base.entry('m:m-after-deny')).toBeDefined())
    expect(base.entry('m:m-denied')).toMatchObject({
      kind: 'thought',
      streaming: false,
      durationMs: 400,
    })

    // 3. Streamed thinking ends at content_block_stop before a rowless tool's plugin preflight runs.
    deny = false
    base.now = 6_000
    query.emit(
      {
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'm-streamed' } },
      } as SdkMessage,
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'Streamed plan thought' },
        },
      } as SdkMessage,
    )
    await vi.waitFor(() => expect(base.entry('m:m-streamed')).toBeDefined())
    base.now = 6_180
    query.emit({
      type: 'stream_event',
      event: { type: 'content_block_stop', index: 0 },
    } as SdkMessage)
    await vi.waitFor(() =>
      expect(base.entry('m:m-streamed')).toMatchObject({
        kind: 'thought',
        streaming: false,
        durationMs: 180,
      }),
    )
    expect(
      await preToolUse!(
        {
          hook_event_name: 'PreToolUse',
          session_id: sessionId,
          tool_name: 'mcp__kettu__set_plan',
          tool_input: { steps: [] },
          tool_use_id: 'tu-plan-4',
        },
        'tu-plan-4',
        { signal: new AbortController().signal },
      ),
    ).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    })
    expect(base.entry('m:m-streamed')).toMatchObject({
      kind: 'thought',
      streaming: false,
      durationMs: 180,
    })

    query.finish()
    await turn
    s.connection.close()
  })
})
