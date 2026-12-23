// The ask rules of agy 1.6.2: which requests nothing saved in Kettu may answer, and the card they
// get over the connection. The requests are as agy 1.6.1 and 1.6.2 sent them over ACP.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  agent,
  methods,
  type RequestPermissionResponse,
  type SessionUpdate,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyPatches, threadFromSnapshot, type ThreadState } from '@shared/thread'
import type { PermissionRequest, SessionTarget } from '../connection'
import { newTurnScope } from '../session-updates'
import { agyAdminSettingsFile, AgyAskPolicies, askRulesWin, mustAsk } from './agy-ask-rules'
import { parseAgyRule } from './agy-auto-policy'
import { AcpConnection, inProcessTransport } from './connection'

const CTX = { cwd: '/repo', platform: 'darwin' as const }

function call(name: string, rawInput: Record<string, unknown> = {}): ToolCallUpdate {
  return { toolCallId: 'call', name, title: name, rawInput } as ToolCallUpdate
}

const run = (CommandLine: string) => call('run_command', { CommandLine })

/** A project's file with these permission grants. */
const project = (grants: string) => `{"permissionGrants":{"permissionGrants":{${grants}}}}`

function asks(rule: string, toolCall: ToolCallUpdate): boolean {
  return mustAsk(toolCall, { strict: false, rules: [parseAgyRule(rule)!], deny: [] }, CTX).ask
}

describe("agy's ask rules", () => {
  it('win over saved allows from agy 1.6.2 on', () => {
    expect(['1.6.1', '1.6.2', '1.7.0', null].map(askRulesWin)).toEqual([false, true, true, false])
  })

  it.each([
    ['command(git push)', 'git push origin main', true],
    ['command(git push)', 'A=1 git push', true],
    ['command(git push)', 'ls; git push', true],
    ['command(git push)', '/usr/bin/git -C /tmp "push"', true],
    ['command(git push)', 'git status', false],
    ['command(git push)', 'gitk push', false],
    ['command(*)', 'ls', true],
    ['command(npm run *)', 'npm run build', true],
    ['command(regex:git (push|pull).*)', 'git pull', true],
    ['command(regex:git (push|pull).*)', 'git status', false],
    // A pattern JavaScript cannot read is one Kettu cannot rule out.
    ['command(regex:(?i)git)', 'ls', true],
    ['unsandboxed(make)', 'make all', true],
    ['write_file(/repo)', 'make all', false],
  ])('%s and the command %s: %s', (rule, command, expected) => {
    expect(asks(rule, run(command))).toBe(expected)
  })

  it('name files, sites and MCP tools', () => {
    const write = call('write_file', { Path: '/repo/src/a.ts' })
    expect(asks('write_file(src)', write)).toBe(true)
    expect(asks('write_file(/repo/src/**/*.ts)', write)).toBe(true)
    expect(asks('write_file(docs)', write)).toBe(false)
    expect(asks('read_file(src)', write)).toBe(false)
    expect(asks('read_file(/etc)', call('read_file', { Path: '/etc/hosts' }))).toBe(true)
    const page = call('read_url', { Url: 'https://docs.example.com/a' })
    expect(asks('read_url(example.com)', page)).toBe(true)
    expect(asks('read_url(example.org)', page)).toBe(false)
    const tool = call('mcp_github_create_issue')
    for (const rule of ['mcp(*)', 'mcp(github/*)', 'mcp(github/create_issue)']) {
      expect(asks(rule, tool)).toBe(true)
    }
    expect(asks('mcp(linear/*)', tool)).toBe(false)
  })

  it('leave everything to the user under strict tool permission', () => {
    expect(mustAsk(call('mcp_browser_click'), { strict: true, rules: [], deny: [] }, CTX)).toEqual({
      ask: true,
      rule: false,
    })
  })
})

describe("agy's settings and an always allow of Kettu's", () => {
  let home: string
  let logged: string[]
  const put = async (file: string, text: string) => {
    const full = path.join(home, file)
    await mkdir(path.dirname(full), { recursive: true })
    await writeFile(full, text)
  }
  const USER = '.gemini/antigravity-cli/settings.json'
  const settings = (text: string) => put(USER, text)
  const SHARED = '.gemini/config/config.json'
  const PROJECT = '.gemini/config/projects/default-cli-project.json'
  const PROJECT_ID = '.gemini/antigravity-cli/cache/default_project_id.txt'
  const ADMIN = 'admin/admin_settings.json'
  const load = () =>
    new AgyAskPolicies({
      home,
      adminFile: path.join(home, ADMIN),
      log: (message) => logged.push(message),
    })

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'agy-ask-'))
    logged = []
  })
  afterEach(() => rm(home, { recursive: true, force: true }))

  it('reads the rules again once they changed, and asks when it cannot read them', async () => {
    const policies = load()
    expect(await policies.read()).toEqual({ strict: false, rules: [], deny: [] })
    await settings(
      '{"toolPermission":"strict","permissions":{"ask":["command(ls)","nonsense"],"deny":["mcp(*)"]}}',
    )
    expect(await policies.read()).toEqual({
      strict: true,
      rules: [{ action: 'command', target: 'ls' }],
      deny: [{ action: 'mcp', target: '*' }],
    })
    await settings('{')
    expect((await policies.read()).strict).toBe(true)
    await settings('{}')
    expect((await policies.read()).strict).toBe(false)
  })

  it('logs a file it cannot read once, without its path or content', async () => {
    const policies = load()
    await put(SHARED, '{"secret-token"')
    await policies.read()
    await policies.read()
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain('shared')
    expect(logged[0]).not.toContain(home)
    expect(logged[0]).not.toContain('secret-token')
  })

  it('reads the rules of the project agy runs its sessions in', async () => {
    await put(PROJECT_ID, 'mine\n')
    await put(PROJECT, project('"ask":["command(ls)"]'))
    expect((await load().read()).rules).toEqual([])
    await put('.gemini/config/projects/mine.json', project('"ask":["command(pwd)"]'))
    expect((await load().read()).rules).toEqual([{ action: 'command', target: 'pwd' }])
    // An id that names another folder opens no project.
    await put('.gemini/config/other.json', project('"ask":["command(ls)"]'))
    await put(PROJECT_ID, '../other')
    expect(await load().read()).toEqual({ strict: false, rules: [], deny: [] })
  })

  it("knows where each platform has the administrator's file", () => {
    expect(agyAdminSettingsFile('darwin', {})).toBe(
      '/Library/Application Support/Antigravity/admin_settings.json',
    )
    expect(agyAdminSettingsFile('linux', {})).toBe('/etc/antigravity/admin_settings.json')
    expect(agyAdminSettingsFile('win32', {})).toBe(
      'C:\\ProgramData\\Antigravity\\admin_settings.json',
    )
    expect(agyAdminSettingsFile('win32', { PROGRAMDATA: 'D:\\Data' })).toBe(
      'D:\\Data\\Antigravity\\admin_settings.json',
    )
  })

  it.each([
    ['{"agentControls":{"permissionPreset":"default"}}', true],
    ['{"agentControls":{"permissionPreset":"auto"}}', true],
    ['{"agentControls":{"permissionPreset":"turbo"}}', false],
    ['{"gateway":{"enabled":false}}', false],
    // A policy Kettu does not know, which agy refuses too.
    ['{"agentControls":{"permissionPreset":"other"}}', true],
  ])("the administrator's %s has commands asked: %s", async (text, expected) => {
    await put(ADMIN, text)
    expect(mustAsk(run('ls'), await load().read(), CTX).ask).toBe(expected)
  })

  it.each([
    ['disabled', true],
    ['request_review', true],
    ['not_enforced', false],
  ])("the administrator's %s policy has browser scripts asked: %s", async (policy, expected) => {
    await put(ADMIN, `{"browserControls":{"javascriptExecutionPolicy":"${policy}"}}`)
    const read = await load().read()
    expect(mustAsk(call('mcp_chrome_devtools_evaluate_script'), read, CTX).ask).toBe(expected)
    expect(mustAsk(call('mcp_chrome_devtools_click'), read, CTX).ask).toBe(false)
    expect(mustAsk(run('ls'), read, CTX).ask).toBe(false)
  })

  /** Two requests for one call, the first card answered with its lasting allow when it has one. */
  async function twice(
    version: string,
    name: string,
    rawInput: Record<string, unknown>,
    mode = 'default',
  ) {
    const responses: RequestPermissionResponse[] = []
    const app = agent({ name: 'agy-test' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
        agentInfo: { name: 'Antigravity ACP Server', version },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 's-1' }))
      .onRequest(methods.agent.session.prompt, async ({ client, params: { sessionId } }) => {
        for (const toolCallId of ['call-1', 'call-2']) {
          const toolCall = { toolCallId, name, title: name, status: 'pending', rawInput }
          const update = { sessionUpdate: 'tool_call', ...toolCall } as unknown as SessionUpdate
          await client.notify(methods.client.session.update, { sessionId, update })
          responses.push(
            await client.request(methods.client.session.requestPermission, {
              sessionId,
              toolCall,
              options: [
                { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
              ],
            } as never),
          )
        }
        return { stopReason: 'end_turn' }
      })
    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      home,
      agyAdminSettings: path.join(home, ADMIN),
      platform: 'darwin',
    })
    let thread: ThreadState = threadFromSnapshot({
      session: {
        id: 's',
        agentId: 'antigravity',
        projectPath: '/repo',
        acpSessionId: 's-1',
        status: 'running',
        title: null,
        config: [{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', value: mode }],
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
    const cards: PermissionRequest[] = []
    const scope = newTurnScope()
    let n = 0
    const target: SessionTarget = {
      context: () => ({
        thread,
        replaying: false,
        cancelling: false,
        scope,
        now: 5_000,
        nextId: () => `e:${++n}`,
        sessionIdFor: () => null,
      }),
      apply: (output) => {
        thread = applyPatches(thread, output.patches)
      },
      requestPermission: async (request) => {
        cards.push(request)
        target.apply(request.output)
        const lasting = request.options.find((option) => option.kind === 'allow_always')
        return { optionId: lasting?.id ?? 'allow' }
      },
      send: () => {},
      startMode: () => null,
    }
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    connection.register(sessionId, target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
    connection.close()
    expect(responses).toEqual(
      [1, 2].map(() => ({ outcome: { outcome: 'selected', optionId: 'allow' } })),
    )
    return cards.map((card) => ({
      call: card.toolCallId,
      lasting: card.options.some((option) => option.kind === 'allow_always'),
      mustAsk: card.mustAsk === true,
    }))
  }

  const ONCE = [{ call: 'call-1', lasting: true, mustAsk: false }]
  const EACH = ['call-1', 'call-2'].map((id) => ({ call: id, lasting: false, mustAsk: true }))
  const COMMAND = ['run_command', { CommandLine: 'git status' }] as const

  it('asks each time for what an ask rule names, from agy 1.6.2 on', async () => {
    await settings('{"permissions":{"allow":["command(git)"],"ask":["command(git)"]}}')
    expect(await twice('1.6.2', ...COMMAND)).toEqual(EACH)
    expect(await twice('1.6.1', ...COMMAND)).toEqual(ONCE)
  })

  it('keeps the always allow for what no rule names', async () => {
    await settings('{"permissions":{"ask":["command(git push)"]}}')
    expect(await twice('1.6.2', ...COMMAND)).toEqual(ONCE)
  })

  const shared = (grants: string) => `{"userSettings":{"globalPermissionGrants":{${grants}}}}`
  const snake = (grants: string) => `{"user_settings":{"global_permission_grants":{${grants}}}}`
  const preset = (name: string) => `// MDM\n{"agentControls":{"permissionPreset":"${name}",},}`

  it.each([
    ['shared', SHARED, shared('"ask":["command(git)"]'), shared('"ask":["command(npm)"]')],
    ['shared', SHARED, snake('"ask":["command(git)"]'), snake('"allow":["command(git)"]')],
    ['shared', SHARED, `\uFEFF${shared('"deny":["command(git)"]')}`, `\uFEFF${shared('')}`],
    ['project', PROJECT, project('"ask":["command(git)"]'), project('"ask":["command(npm)"]')],
    ['project', PROJECT, project('"deny":["command(git)"]'), '{"name":"CLI Project"}'],
    ['administrator', ADMIN, preset('request_review'), preset('turbo')],
  ])('asks each time for what the %s settings alone want asked', async (_, file, rule, none) => {
    await put(file, rule)
    expect(await twice('1.6.2', ...COMMAND)).toEqual(EACH)
    expect(await twice('1.6.1', ...COMMAND)).toEqual(ONCE)
    await put(file, none)
    expect(await twice('1.6.2', ...COMMAND)).toEqual(ONCE)
  })

  it.each([
    ['user', USER],
    ['shared', SHARED],
    ['project', PROJECT],
    ['administrator', ADMIN],
  ])('asks each time when the %s settings cannot be read', async (_, file) => {
    await put(file, '{"permissions":')
    expect(await twice('1.6.2', ...COMMAND)).toEqual(EACH)
    await rm(path.join(home, file))
    await mkdir(path.join(home, file))
    expect(await twice('1.6.2', ...COMMAND)).toEqual(EACH)
  })

  it('asks each time under strict tool permission, from agy 1.6.2 on', async () => {
    await settings('{"toolPermission":"strict","permissions":{"allow":["command(git)"]}}')
    expect(await twice('1.6.2', ...COMMAND)).toEqual(EACH)
    expect(await twice('1.6.1', ...COMMAND)).toEqual(ONCE)
  })

  describe('in Auto mode', () => {
    const auto = (version: string) => twice(version, ...COMMAND, 'auto')
    const user = (grants: string) => `{"permissions":{${grants}}}`

    it('lets a safe command through without any settings', async () => {
      expect(await auto('1.6.2')).toEqual([])
      expect(await auto('1.6.1')).toEqual([])
    })

    it.each([
      ['user', USER, user('"ask":["command(git)"]'), user('"ask":["command(npm)"]')],
      ['user', USER, user('"deny":["command(git)"]'), user('"allow":["command(git)"]')],
      ['user', USER, '{"toolPermission":"strict"}', '{"toolPermission":"request-review"}'],
      ['shared', SHARED, shared('"ask":["command(git)"]'), shared('"ask":["command(npm)"]')],
      ['shared', SHARED, shared('"deny":["command(git)"]'), shared('"allow":["command(git)"]')],
      ['project', PROJECT, project('"ask":["command(git)"]'), project('"ask":["command(npm)"]')],
      ['project', PROJECT, project('"deny":["command(git)"]'), '{"name":"CLI Project"}'],
      ['administrator', ADMIN, preset('request_review'), preset('turbo')],
    ])('asks for what the %s settings alone want asked', async (_, file, rule, none) => {
      await put(file, rule)
      expect(await auto('1.6.2')).toEqual(EACH)
      // There an answer given on the card still counts for the session.
      expect(await auto('1.6.1')).toEqual(ONCE)
      await put(file, none)
      expect(await auto('1.6.2')).toEqual([])
      expect(await auto('1.6.1')).toEqual([])
    })

    it.each([
      ['user', USER],
      ['shared', SHARED],
      ['project', PROJECT],
      ['administrator', ADMIN],
    ])('asks when the %s settings cannot be read', async (_, file) => {
      await put(file, '{"permissions":')
      expect(await auto('1.6.2')).toEqual(EACH)
      expect(await auto('1.6.1')).toEqual(ONCE)
    })
  })
})
