// What Kettu sends DeepSeek Harness: answers to its questions and plans, the MCP servers it mounts
// and the errors a turn ends with.

import { EventEmitter } from 'node:events'
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseDocument } from 'yaml'
import type { AgentAccount } from '@shared/agent-host'
import type { ModelProvider } from '@shared/providers'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type BackgroundTaskView,
  type ThreadState,
} from '@shared/thread'
import { DEEPSEEK } from '../agents/deepseek'
import { AgentRequestError, type PermissionRequest, type SessionTarget } from '../connection'
import type { ProcessControl, ProcessRow } from '../process-tree'
import { buildSessionProviderLaunch } from '../providers/adapters'
import { newTurnScope } from '../session-updates'
import {
  DshConnection,
  mcpPatch,
  planAnswer,
  promptContent,
  providerPatch,
  questionResult,
  serverName,
  turnError,
} from './connection'
import { configOptions, listedModelChoices, modelChoices } from './options'
import { listingRows, readListing } from './listing'
import type { QuestionRequest } from './protocol'
import { mergeRoutes } from './routes'
import { extractDshStderrDetail } from './stderr'

const ASK: QuestionRequest = {
  requestId: 'q1',
  sessionId: 'kettu-1',
  questions: [
    {
      id: 'color',
      question: 'Which color?',
      header: 'Color',
      options: [{ label: 'Red', description: 'warm' }, { label: 'Blue' }],
    },
    {
      id: 'size',
      question: 'Sizes?',
      multiSelect: true,
      options: [{ label: 'S' }, { label: 'M' }],
    },
  ],
}

describe('dsh answers', () => {
  it('answers every question by its id, a skipped one with nothing chosen', () => {
    expect(
      questionResult(ASK, {
        answers: [{ question: 0, choices: [1], text: '  a darker one ' }],
      }),
    ).toEqual({
      answers: [
        { id: 'color', selected: ['Blue'], custom: 'a darker one' },
        { id: 'size', selected: [] },
      ],
    })
  })

  it('takes several choices of a multiple choice question', () => {
    expect(
      questionResult(ASK, {
        answers: [
          { question: 0, choices: [0] },
          { question: 1, choices: [0, 1] },
        ],
      }),
    ).toMatchObject({ answers: [{ selected: ['Red'] }, { selected: ['S', 'M'] }] })
  })

  it('reads a dismissed card, or a form answer it never asked for, as a dismissal', () => {
    expect(questionResult(ASK, 'cancelled')).toEqual({ cancelled: true })
    expect(questionResult(ASK, { values: {} })).toEqual({ cancelled: true })
  })

  it('answers the first question from a client that only picks an option', () => {
    expect(questionResult(ASK, { optionId: 'answer:0' })).toEqual({
      answers: [
        { id: 'color', selected: ['Red'] },
        { id: 'size', selected: [] },
      ],
    })
    expect(questionResult(ASK, { optionId: 'other' })).toEqual({ cancelled: true })
  })

  it('approves a plan with its own label, and sends a note back as the user’s words', () => {
    const review = {
      id: 'plan-review',
      options: [{ label: 'Approve' }, { label: 'Keep planning' }],
    }
    expect(planAnswer(review, 'Approve', { optionId: 'approve' })).toEqual({
      answers: [{ id: 'plan-review', selected: ['Approve'] }],
    })
    expect(planAnswer(review, 'Approve', { optionId: 'keep', note: 'Add tests' })).toEqual({
      answers: [{ id: 'plan-review', selected: ['Keep planning'], custom: 'Add tests' }],
    })
    expect(planAnswer(review, 'Approve', null)).toEqual({ cancelled: true })
  })
})

describe('dsh MCP patch', () => {
  it('writes no header or environment value into the file, only the variables that hold them', () => {
    const { yaml, env } = mcpPatch([
      {
        type: 'http',
        name: 'kettu',
        url: 'http://127.0.0.1:4100/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer secret-token' }],
        secret: true,
      },
      {
        type: 'stdio',
        name: 'my server',
        command: '/usr/bin/node',
        args: ['server.js', '--flag'],
        env: [{ name: 'API_TOKEN', value: 'sk-abc' }],
      },
    ])
    expect(yaml).not.toContain('secret-token')
    expect(yaml).not.toContain('sk-abc')
    expect(yaml).toContain('"Authorization": !!js process.env.KETTU_MCP_SECRET_0')
    expect(yaml).toContain('"API_TOKEN": !!js process.env.KETTU_MCP_SECRET_1')
    expect(env).toEqual({ KETTU_MCP_SECRET_0: 'Bearer secret-token', KETTU_MCP_SECRET_1: 'sk-abc' })
    expect(Object.keys(env).every((name) => name.includes('SECRET'))).toBe(true)
    expect(yaml).toContain('serverName: "my_server"')
    expect(yaml).toContain('args: ["server.js", "--flag"]')
  })

  it('quotes what a server names, so no value can add rows of its own', () => {
    const { yaml } = mcpPatch([
      {
        type: 'stdio',
        name: 'x',
        command: '/bin/x\n- insert: [{name: evil}]',
        args: ['"; process.exit()'],
        env: [],
      },
    ])
    expect(yaml).toContain('command: "/bin/x\\n- insert: [{name: evil}]"')
    expect(yaml.split('\n').filter((line) => line.startsWith('- '))).toEqual(['- insert:'])
  })

  it('writes nothing for no servers, and leaves out SSE, which dsh does not speak', () => {
    expect(mcpPatch([]).yaml).toBe('')
    expect(mcpPatch([{ type: 'sse', name: 'old', url: 'http://x', headers: [] }]).yaml).toBe('')
  })

  it('makes server names dsh accepts, each once', () => {
    const taken = new Set(['kettu'])
    expect(serverName('kettu', taken)).toBe('kettu_2')
    expect(serverName('a'.repeat(40), new Set())).toBe('a'.repeat(32))
    expect(serverName('ä b', new Set())).toBe('__b')
  })
})

describe('dsh turns', () => {
  it('asks for a sign-in when the provider refuses the credentials', () => {
    const error = turnError({ message: 'Unauthorized', code: 'AUTH', status: 401 })
    expect(error).toBeInstanceOf(AgentRequestError)
    expect((error as AgentRequestError).kind).toBe('auth_required')
  })

  it('keeps the provider’s status, which tells an empty balance', () => {
    const error = turnError({ message: 'Insufficient Balance', code: 'QUOTA', status: 402 })
    expect(error).toMatchObject({ kind: 'agent_error', data: { code: 'QUOTA', status: 402 } })
  })

  it('sends text and images in order, and a file link as a path dsh reads itself', () => {
    expect(
      promptContent(
        [
          { type: 'text', text: 'look' },
          { type: 'image', mimeType: 'image/png', data: 'AAAA' },
          { type: 'resource_link', uri: 'file:///work/app/a%20b.ts', name: 'a b.ts' },
        ],
        'linux',
      ),
    ).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'text', text: '@/work/app/a b.ts' },
    ])
  })

  it('decodes Windows drive, encoded, and UNC file URIs without a leading slash (#7698)', () => {
    const encodedDrive = pathToFileURL('C:\\Users\\Alice\\my project\\中文 100% #1.ts', {
      windows: true,
    }).href
    const encodedUnc = pathToFileURL('\\\\fileserver\\shared docs\\文档 100%.wav', {
      windows: true,
    }).href

    expect(
      promptContent(
        [
          { type: 'resource_link', uri: 'file:///C:/Users/Alice/app.ts', name: 'app.ts' },
          { type: 'resource_link', uri: encodedDrive, name: '中文 100% #1.ts' },
          {
            type: 'audio',
            mimeType: 'audio/wav',
            data: '',
            uri: 'file:///c%3a/Users/Alice/clip%20%E9%9F%B3%E9%A2%91.wav',
          },
          { type: 'audio', mimeType: 'audio/wav', data: '' },
          {
            type: 'resource',
            resource: {
              uri: 'file://localhost/D:/my%20repo/%E6%96%87%E6%A1%A3.md',
              mimeType: 'text/markdown',
              text: 'hello',
            },
          },
          {
            type: 'resource',
            resource: {
              uri: 'FILE:///D:/data/archive%20100%25.bin',
              mimeType: 'application/octet-stream',
              blob: 'AAAA',
            },
          },
          {
            type: 'resource_link',
            uri: 'file://fileserver/shared%20docs/dir/spec%20%231.ts',
            name: 'spec #1.ts',
          },
          { type: 'audio', mimeType: 'audio/wav', data: '', uri: encodedUnc },
          {
            type: 'resource',
            resource: {
              uri: 'file://127.0.0.1/C$/Users/Alice/readme.txt',
              mimeType: 'text/plain',
              text: 'unc',
            },
          },
        ],
        'win32',
      ),
    ).toEqual([
      { type: 'text', text: '@C:\\Users\\Alice\\app.ts' },
      { type: 'text', text: '@C:\\Users\\Alice\\my project\\中文 100% #1.ts' },
      { type: 'text', text: 'c:\\Users\\Alice\\clip 音频.wav' },
      { type: 'text', text: '<file path="D:\\my repo\\文档.md">\nhello\n</file>' },
      { type: 'text', text: 'D:\\data\\archive 100%.bin' },
      { type: 'text', text: '@\\\\fileserver\\shared docs\\dir\\spec #1.ts' },
      { type: 'text', text: '\\\\fileserver\\shared docs\\文档 100%.wav' },
      {
        type: 'text',
        text: '<file path="\\\\127.0.0.1\\C$\\Users\\Alice\\readme.txt">\nunc\n</file>',
      },
    ])
  })

  it('decodes POSIX file URIs with spaces, CJK, percent-encoding, and localhost authority (#7698)', () => {
    const encodedPosix = pathToFileURL('/Users/alice/my project/中文 100% #1.ts', {
      windows: false,
    }).href

    expect(
      promptContent(
        [
          { type: 'resource_link', uri: encodedPosix, name: '中文 100% #1.ts' },
          {
            type: 'audio',
            mimeType: 'audio/wav',
            data: '',
            uri: 'file://localhost/work/app/audio%20%E9%9F%B3%E9%A2%91.wav',
          },
          {
            type: 'resource',
            resource: {
              uri: 'FILE:///work/app/notes%20100%25.md',
              mimeType: 'text/markdown',
              text: 'body',
            },
          },
          {
            type: 'resource',
            resource: {
              uri: 'file:///work/app/blob%20file.bin',
              mimeType: 'application/octet-stream',
              blob: 'AAAA',
            },
          },
        ],
        'darwin',
      ),
    ).toEqual([
      { type: 'text', text: '@/Users/alice/my project/中文 100% #1.ts' },
      { type: 'text', text: '/work/app/audio 音频.wav' },
      { type: 'text', text: '<file path="/work/app/notes 100%.md">\nbody\n</file>' },
      { type: 'text', text: '/work/app/blob file.bin' },
    ])
  })

  it('keeps non-file and invalid file URIs intact as a safe fallback (#7698)', () => {
    expect(
      promptContent(
        [
          { type: 'resource_link', uri: 'https://example.com/a%20b.ts', name: 'a b.ts' },
          { type: 'resource_link', uri: 'C:\\Users\\Alice\\plain.ts', name: 'plain.ts' },
          { type: 'resource_link', uri: 'file:relative.txt', name: 'relative.txt' },
          { type: 'audio', mimeType: 'audio/wav', data: '', uri: 'file:///C:/Users/%E0%A4%A.wav' },
          { type: 'audio', mimeType: 'audio/wav', data: '', uri: 'file:///C:/Users/a%2Fb.wav' },
          { type: 'resource_link', uri: 'file:///work/app/posix-only.ts', name: 'posix-only.ts' },
        ],
        'win32',
      ),
    ).toEqual([
      { type: 'text', text: '@https://example.com/a%20b.ts' },
      { type: 'text', text: '@C:\\Users\\Alice\\plain.ts' },
      { type: 'text', text: '@file:relative.txt' },
      { type: 'text', text: 'file:///C:/Users/%E0%A4%A.wav' },
      { type: 'text', text: 'file:///C:/Users/a%2Fb.wav' },
      { type: 'text', text: '@file:///work/app/posix-only.ts' },
    ])

    expect(
      promptContent(
        [
          { type: 'resource_link', uri: '/work/app/plain.ts', name: 'plain.ts' },
          { type: 'resource_link', uri: 'file:relative.txt', name: 'relative.txt' },
          { type: 'audio', mimeType: 'audio/wav', data: '', uri: 'file:///tmp/%E0%A4%A.wav' },
          { type: 'audio', mimeType: 'audio/wav', data: '', uri: 'file:///tmp/a%2Fb.wav' },
          {
            type: 'resource_link',
            uri: 'file://fileserver/share/remote.ts',
            name: 'remote.ts',
          },
        ],
        'linux',
      ),
    ).toEqual([
      { type: 'text', text: '@/work/app/plain.ts' },
      { type: 'text', text: '@file:relative.txt' },
      { type: 'text', text: 'file:///tmp/%E0%A4%A.wav' },
      { type: 'text', text: 'file:///tmp/a%2Fb.wav' },
      { type: 'text', text: '@file://fileserver/share/remote.ts' },
    ])
  })
})

describe('dsh full-access permission upgrades', () => {
  function fakeDsh() {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const rawChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => {
        rawChild.exitCode = 0
        stdout.end()
        rawChild.emit('exit', 0, null)
        return true
      },
    })
    const child = rawChild as unknown as ChildProcess

    const received: { id?: number; method?: string; params?: unknown; result?: unknown }[] = []
    const answers = new Map<number, (result: unknown) => void>()
    let reqId = 100
    let buf = ''
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line) as {
          id?: number
          method?: string
          params?: unknown
          result?: unknown
        }
        received.push(msg)
        if (msg.method === undefined && msg.id !== undefined) {
          answers.get(msg.id)?.(msg.result)
          answers.delete(msg.id)
          continue
        }
        if (msg.id !== undefined) {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`)
        }
      }
    })

    const request = (method: string, params: unknown): Promise<unknown> => {
      const id = ++reqId
      return new Promise((resolve) => {
        answers.set(id, resolve)
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    }

    const notify = (method: string, params: unknown): void => {
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    }

    return { child, received, request, notify }
  }

  it('auto-approves root and subagent approval/request after upgrading from read-only to danger-full-access, while respecting PLUG-7', async () => {
    const proc = fakeDsh()
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: ['acp'],
        env: {},
        shell: false,
        display: { command: 'dsh', args: ['acp'], env: {} },
      },
      env: { DSH_HOME: '/nonexistent-dsh-home' },
      spawn: () => proc.child,
      hooks: {
        log: () => {},
        traffic: () => {},
        ignored: () => {},
        account: () => {},
      },
    })
    const opened = await connection.newSession('/repo')
    await connection.setConfigOption(opened.sessionId, 'mode', 'read-only')

    const asked: PermissionRequest[] = []
    let pluginDeny = false
    const makeTarget = (): SessionTarget => ({
      context: () =>
        ({
          thread: { session: { config: [] }, byId: {}, order: [] },
          replaying: false,
          cancelling: false,
          scope: 1,
          now: 0,
          nextId: () => 'e-1',
          sessionIdFor: () => null,
        }) as unknown as ReturnType<SessionTarget['context']>,
      apply: () => {},
      requestPermission: async (req) => {
        asked.push(req)
        return { optionId: 'allow-once' }
      },
      hasPermissionPlugins: () => pluginDeny,
      checkPermissionPlugin: async () => (pluginDeny ? { optionId: 'reject' } : null),
      send: () => {},
      requeue: () => {},
      startMode: () => null,
    })

    connection.register(opened.sessionId, makeTarget())
    connection.register('sub-1', makeTarget())

    // 启动进程并派发回合（read-only 模式下启动）。
    const running = connection.prompt(opened.sessionId, [{ type: 'text', text: 'do edits' }])
    await vi.waitFor(() =>
      expect(proc.received.some((msg) => msg.method === 'session/prompt')).toBe(true),
    )
    proc.notify('subagent.started', {
      parentSessionId: opened.sessionId,
      childSessionId: 'sub-1',
    })

    // 运行期间手动切到完全访问。
    await connection.setConfigOption(opened.sessionId, 'mode', 'danger-full-access')

    // 即使当前回合或子代理继续发来 approval/request，均自动放行且不弹窗。
    expect(
      await proc.request('approval/request', {
        sessionId: opened.sessionId,
        callId: 'c-1',
      }),
    ).toEqual({ outcome: 'allowed-once' })
    expect(
      await proc.request('approval/request', {
        sessionId: 'sub-1',
        callId: 'c-2',
      }),
    ).toEqual({ outcome: 'allowed-once' })
    expect(asked).toHaveLength(0)

    // PLUG-7：插件预检拒绝时返回 rejected。
    pluginDeny = true
    expect(
      await proc.request('approval/request', {
        sessionId: opened.sessionId,
        callId: 'c-3',
      }),
    ).toEqual({ outcome: 'rejected' })
    expect(asked).toHaveLength(0)

    proc.notify('session.event', {
      sessionId: opened.sessionId,
      event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    })
    await running
    connection.close()
  })

  it('starts directly in danger-full-access when fullAccess is requested on a visible session', async () => {
    const proc = fakeDsh()
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: ['acp'],
        env: {},
        shell: false,
        display: { command: 'dsh', args: ['acp'], env: {} },
      },
      env: { DSH_HOME: '/nonexistent-dsh-home' },
      spawn: () => proc.child,
      hooks: {
        log: () => {},
        traffic: () => {},
        ignored: () => {},
        account: () => {},
      },
    })
    const opened = await connection.newSession('/repo', { fullAccess: true })
    expect(opened.config.find((o) => o.id === 'mode')?.value).toBe('danger-full-access')

    const regular = await connection.newSession('/repo', {})
    expect(regular.config.find((o) => o.id === 'mode')?.value).toBe('workspace-write')

    const hidden = await connection.newSession('/repo', {
      fullAccess: true,
      hidden: 'sample',
      providerLaunch: {
        env: {},
        dshProvider: {
          providerKey: 'kettu_test',
          displayName: 'Test',
          api: 'openai-completions',
          baseUrl: 'https://example.com/v1',
          model: 'deepseek-chat',
          authKind: 'bearer',
          apiKey: 'sk-test',
          headers: {},
          models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text'] }],
        },
      },
    })
    expect(hidden.config.find((o) => o.id === 'mode')?.value).toBe('workspace-write')
    connection.close()
  })
})

describe('dsh static model provider temporary --patch', () => {
  const tempDirs: string[] = []

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  function fakeDsh() {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const rawChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => {
        rawChild.exitCode = 0
        stdout.end()
        rawChild.emit('exit', 0, null)
        return true
      },
    })
    const child = rawChild as unknown as ChildProcess
    const received: { id?: number; method?: string; params?: unknown }[] = []
    let buf = ''
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line) as { id?: number; method?: string; params?: unknown }
        received.push(msg)
        if (msg.id !== undefined) {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`)
        }
      }
    })
    const notify = (method: string, params: unknown): void => {
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    }
    return { child, received, notify }
  }

  it('compiles providerPatch with zero plaintext secrets on disk and SECRET-named env vars', () => {
    const { yaml, env } = providerPatch({
      providerKey: 'kettu_custom',
      displayName: 'My Custom\n- insert: [{name: evil}]',
      api: 'openai-completions',
      baseUrl: 'https://proxy.example.com/v1',
      model: 'deepseek-chat',
      authKind: 'bearer',
      apiKey: 'sk-super-secret-value',
      headers: {
        Authorization: 'Bearer sk-header-secret',
        'X-Tenant': 'acme',
      },
      models: [
        {
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          contextWindow: 131_072,
          maxTokens: 8_192,
          input: ['text', 'image'],
        },
      ],
    })

    expect(yaml).not.toContain('sk-super-secret-value')
    expect(yaml).not.toContain('sk-header-secret')
    expect(yaml).not.toContain('acme')
    expect(yaml).toContain('apiKeyEnv: "KETTU_PROVIDER_SECRET_KEY"')
    expect(yaml).toContain('"Authorization": !!js process.env.KETTU_PROVIDER_SECRET_HEADER_0')
    expect(yaml).toContain('"X-Tenant": !!js process.env.KETTU_PROVIDER_SECRET_HEADER_1')
    expect(yaml).toContain('displayName: "My Custom\\n- insert: [{name: evil}]"')
    expect(yaml).toContain('provider: "kettu_custom"')
    expect(yaml).toContain('model: "deepseek-chat"')
    expect(yaml.split('\n').filter((line) => line.startsWith('- '))).toEqual([
      '- id: llm-pi-ai',
      '- id: agent-default-model',
    ])
    expect(env).toEqual({
      KETTU_PROVIDER_SECRET_KEY: 'sk-super-secret-value',
      KETTU_PROVIDER_SECRET_HEADER_0: 'Bearer sk-header-secret',
      KETTU_PROVIDER_SECRET_HEADER_1: 'acme',
    })
    expect(Object.keys(env).every((key) => key.includes('SECRET'))).toBe(true)

    // Anthropic + Bearer：不输出 apiKeyEnv，仅通过环境变量引用 Authorization 头
    const anthropic = providerPatch({
      providerKey: 'kettu_magpie',
      displayName: 'Magpie',
      api: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:3425',
      model: 'claude-sonnet-4-5',
      authKind: 'bearer',
      apiKey: null,
      headers: { Authorization: 'Bearer local-magpie-token' },
      models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', input: ['text', 'image'] }],
    })
    expect(anthropic.yaml).not.toContain('apiKeyEnv')
    expect(anthropic.yaml).not.toContain('local-magpie-token')
    expect(anthropic.env).toEqual({
      KETTU_PROVIDER_SECRET_HEADER_0: 'Bearer local-magpie-token',
    })
  })

  it('spawns dsh --profile sdk with 0600 temp --patch, cleans up on close, skips account override, and never touches user cordis.patch.yml', async () => {
    const dshHome = await makeTempDir('kettu-dsh-home-')
    const sdkDir = path.join(dshHome, 'profiles', 'sdk')
    await mkdir(sdkDir, { recursive: true })
    const homePatchPath = path.join(dshHome, 'cordis.patch.yml')
    const sdkPatchPath = path.join(sdkDir, 'cordis.patch.yml')
    const credsPath = path.join(dshHome, '.credentials.yaml')
    const originalHomePatch = '# user home patch\n- id: llm-pi-ai\n  config:\n    providers: {}\n'
    const originalSdkPatch = '# user sdk patch\n- insert: []\n'
    const originalCreds = 'version: 1\nrefs:\n  OTHER_KEY: keep-me\n'
    await writeFile(homePatchPath, originalHomePatch, 'utf8')
    await writeFile(sdkPatchPath, originalSdkPatch, 'utf8')
    await writeFile(credsPath, originalCreds, 'utf8')

    const proc = fakeDsh()
    const accounts: AgentAccount[] = []
    let capturedArgs: readonly string[] = []
    let capturedEnv: Record<string, string | undefined> = {}
    let patchFileDuringRun = ''

    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { DSH_HOME: dshHome },
      spawn: (request) => {
        capturedArgs = request.args
        capturedEnv = request.env
        const idx = request.args.indexOf('--patch')
        if (idx >= 0) patchFileDuringRun = request.args[idx + 1] ?? ''
        return proc.child
      },
      hooks: {
        log: () => {},
        traffic: () => {},
        ignored: () => {},
        account: (account) => accounts.push(account),
      },
    })

    const opened = await connection.newSession('/repo', {
      providerLaunch: {
        env: {},
        dshProvider: {
          providerKey: 'kettu_openrouter',
          displayName: 'OpenRouter',
          api: 'openai-completions',
          baseUrl: 'https://openrouter.ai/api/v1',
          model: 'deepseek/deepseek-r1',
          authKind: 'bearer',
          apiKey: 'sk-or-secret-token',
          headers: { 'HTTP-Referer': 'https://kettu.sh' },
          models: [
            {
              id: 'deepseek/deepseek-r1',
              name: 'DeepSeek R1',
              contextWindow: 131_072,
              input: ['text', 'image'],
            },
          ],
        },
      },
    })

    // 未配置官方 DeepSeek 登录态时不应上报账号也不应报 auth_required，且静态服务商会话不暴露不兼容的 effort 选项
    expect(accounts).toHaveLength(0)
    expect(opened.config.some((o) => o.category === 'thought_level')).toBe(false)

    const turn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'hello' }])
    await vi.waitFor(() =>
      expect(proc.received.some((msg) => msg.method === 'session/prompt')).toBe(true),
    )

    expect(capturedArgs).toContain('--profile')
    expect(capturedArgs).toContain('sdk')
    expect(patchFileDuringRun).toBeTruthy()
    expect(patchFileDuringRun).not.toBe(homePatchPath)
    expect(patchFileDuringRun).not.toBe(sdkPatchPath)

    const patchContentDuringRun = await readFile(patchFileDuringRun, 'utf8')
    const patchModeDuringRun = (await stat(patchFileDuringRun)).mode & 0o777
    if (process.platform !== 'win32') expect(patchModeDuringRun).toBe(0o600)
    expect(patchContentDuringRun).toContain('kettu_openrouter')
    expect(patchContentDuringRun).toContain('https://openrouter.ai/api/v1')
    expect(patchContentDuringRun).not.toContain('sk-or-secret-token')
    expect(capturedEnv.KETTU_PROVIDER_SECRET_KEY).toBe('sk-or-secret-token')
    expect(capturedEnv.KETTU_PROVIDER_SECRET_HEADER_0).toBe('https://kettu.sh')

    const initReq = proc.received.find((msg) => msg.method === 'initialize')
    expect(initReq?.params).toEqual({
      cwd: '/repo',
      approvalRequests: true,
      provider: 'kettu_openrouter',
      model: 'deepseek/deepseek-r1',
      capabilities: { userQuestions: true },
    })

    proc.notify('session.event', {
      sessionId: opened.sessionId,
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: { id: 'a-patch-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    })
    proc.notify('session.event', {
      sessionId: opened.sessionId,
      event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    })
    await turn

    // 关闭会话后，临时 --patch 目录必须被彻底清理。
    await connection.closeSession(opened.sessionId)
    await expect(access(path.dirname(patchFileDuringRun))).rejects.toThrow()

    // 用户原有 cordis.patch.yml 与 .credentials.yaml 必须一字节未改。
    expect(await readFile(homePatchPath, 'utf8')).toBe(originalHomePatch)
    expect(await readFile(sdkPatchPath, 'utf8')).toBe(originalSdkPatch)
    expect(await readFile(credsPath, 'utf8')).toBe(originalCreds)
    expect(accounts).toHaveLength(0)

    connection.close()
  })

  it('cleans up temporary --patch directory immediately when spawn throws', async () => {
    let attemptedPatch = ''
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { DSH_HOME: '/nonexistent-dsh-home' },
      spawn: (request) => {
        const idx = request.args.indexOf('--patch')
        if (idx >= 0) attemptedPatch = request.args[idx + 1] ?? ''
        throw new Error('spawn ENOENT')
      },
      hooks: {
        log: () => {},
        traffic: () => {},
        ignored: () => {},
        account: () => {},
      },
    })

    const opened = await connection.newSession('/repo', {
      providerLaunch: {
        env: {},
        dshProvider: {
          providerKey: 'kettu_custom',
          displayName: 'Custom',
          api: 'openai-completions',
          baseUrl: 'https://proxy.example.com/v1',
          model: 'deepseek-chat',
          authKind: 'bearer',
          apiKey: 'sk-secret',
          models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text', 'image'] }],
        },
      },
    })

    await expect(
      connection.prompt(opened.sessionId, [{ type: 'text', text: 'hi' }]),
    ).rejects.toThrow(/spawn ENOENT/)
    expect(attemptedPatch).toBeTruthy()
    await expect(access(path.dirname(attemptedPatch))).rejects.toThrow()

    connection.close()
  })

  it('compiles reasoningEfforts dict (off: null) and agent-default-model reasoningEffort into valid YAML', () => {
    const { yaml } = providerPatch(
      {
        providerKey: 'kettu_reasoning',
        displayName: 'Reasoning Gateway',
        api: 'openai-completions',
        baseUrl: 'https://proxy.example.com/v1',
        model: 'deepseek-r1',
        authKind: 'bearer',
        apiKey: 'sk-secret',
        models: [
          {
            id: 'deepseek-r1',
            name: 'DeepSeek R1',
            input: ['text', 'image'],
            reasoningEfforts: ['none', 'low', 'high', 'xhigh', 'max'],
          },
          {
            id: 'off-only',
            name: 'Off Only',
            input: ['text'],
            reasoningEfforts: ['off'],
          },
          {
            id: 'plain-chat',
            name: 'Plain Chat',
            input: ['text'],
          },
        ],
      },
      'max',
    )

    const doc = parseDocument(yaml)
    expect(doc.errors).toEqual([])
    const parsed = doc.toJS() as Array<{ id: string; config: Record<string, unknown> }>
    expect(parsed).toHaveLength(2)
    const providerRow = (
      parsed[0]!.config.providers as Record<string, { models: Record<string, unknown>[] }>
    ).kettu_reasoning!
    expect(providerRow.models[0]!.reasoningEfforts).toEqual({
      off: null,
      low: 'low',
      high: 'high',
      xhigh: 'xhigh',
      max: 'max',
    })
    expect(providerRow.models[1]!.reasoningEfforts).toBeUndefined()
    expect(providerRow.models[2]!.reasoningEfforts).toBeUndefined()
    expect(parsed[1]!.config).toEqual({
      provider: 'kettu_reasoning',
      model: 'deepseek-r1',
      reasoningEffort: 'max',
    })

    // mergeRoutes reads the generated YAML cleanly.
    const routes = mergeRoutes([yaml])
    expect(routes.groups[0]?.models[0]?.efforts).toEqual(['off', 'low', 'high', 'xhigh', 'max'])
    expect(routes.selection).toEqual({
      provider: 'kettu_reasoning',
      model: 'deepseek-r1',
      effort: 'max',
    })

    // Unsupported effort or non-reasoning active model omits agent-default-model.reasoningEffort.
    const unsupported = providerPatch(
      {
        providerKey: 'kettu_reasoning',
        displayName: 'Reasoning Gateway',
        api: 'openai-completions',
        baseUrl: 'https://proxy.example.com/v1',
        model: 'deepseek-r1',
        authKind: 'bearer',
        apiKey: 'sk-secret',
        models: [
          {
            id: 'deepseek-r1',
            name: 'DeepSeek R1',
            input: ['text'],
            reasoningEfforts: ['low', 'high'],
          },
        ],
      },
      'max',
    )
    expect(unsupported.yaml).not.toContain('reasoningEffort:')
  })

  it('exposes, passes, and switches reasoningEffort across turns for custom provider sessions', async () => {
    const procs: ReturnType<typeof fakeDsh>[] = []
    const patchContents: string[] = []
    const patchPaths: string[] = []

    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { DSH_HOME: '/nonexistent-dsh-home' },
      spawn: (request) => {
        const idx = request.args.indexOf('--patch')
        if (idx >= 0) patchPaths.push(request.args[idx + 1] ?? '')
        const p = fakeDsh()
        procs.push(p)
        return p.child
      },
      hooks: {
        log: () => {},
        traffic: () => {},
        ignored: () => {},
        account: () => {},
      },
    })

    const launch = {
      env: {},
      effortLevels: ['off', 'low', 'high', 'max'],
      dshProvider: {
        providerKey: 'kettu_custom_reasoning',
        displayName: 'Custom Reasoning',
        api: 'openai-completions' as const,
        baseUrl: 'https://proxy.example.com/v1',
        model: 'deepseek-r1',
        authKind: 'bearer' as const,
        apiKey: 'sk-secret',
        models: [
          {
            id: 'deepseek-r1',
            name: 'DeepSeek R1',
            input: ['text', 'image'] as ('text' | 'image')[],
            reasoningEfforts: ['off', 'low', 'high', 'max'],
          },
        ],
      },
    }

    const opened = await connection.newSession('/repo', { providerLaunch: launch })
    const initialEffort = opened.config.find((o) => o.category === 'thought_level')
    expect(initialEffort).toMatchObject({
      id: 'effort',
      category: 'thought_level',
      type: 'select',
      value: 'low',
      idleOnly: true,
    })
    expect(initialEffort?.choices?.map((c) => c.value)).toEqual(['off', 'low', 'high', 'max'])

    // Pre-start selection updates the active effort without spawning early.
    const beforeStart = await connection.setConfigOption(opened.sessionId, 'effort', 'max')
    expect(beforeStart.find((o) => o.id === 'effort')?.value).toBe('max')
    expect(procs).toHaveLength(0)

    // Reject unsupported effort choices.
    await expect(connection.setConfigOption(opened.sessionId, 'effort', 'xhigh')).rejects.toThrow()

    // First turn writes reasoningEfforts + reasoningEffort: "max" in --patch and initialize.
    const turn1 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'first turn' }])
    await vi.waitFor(() => expect(procs).toHaveLength(1))
    await vi.waitFor(() =>
      expect(procs[0]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
    )
    patchContents.push(await readFile(patchPaths[0]!, 'utf8'))
    expect(patchContents[0]).toContain('reasoningEfforts:')
    expect(patchContents[0]).toContain('off: null')
    expect(patchContents[0]).toContain('max: "max"')
    expect(patchContents[0]).toContain('reasoningEffort: "max"')
    expect(procs[0]!.received.find((m) => m.method === 'initialize')?.params).toEqual({
      cwd: '/repo',
      approvalRequests: true,
      provider: 'kettu_custom_reasoning',
      model: 'deepseek-r1',
      reasoningEffort: 'max',
      capabilities: { userQuestions: true },
    })

    // Mid-turn effort changes are rejected.
    await expect(connection.setConfigOption(opened.sessionId, 'effort', 'low')).rejects.toThrow()

    procs[0]!.notify('session.event', {
      sessionId: opened.sessionId,
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: { id: 'a-eff-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    })
    procs[0]!.notify('session.event', {
      sessionId: opened.sessionId,
      event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    })
    await turn1

    // Selecting the unchanged effort does not restart the running process.
    const unchanged = await connection.setConfigOption(opened.sessionId, 'effort', 'max')
    expect(unchanged.find((o) => o.id === 'effort')?.value).toBe('max')
    expect(procs).toHaveLength(1)

    // Switching effort between turns stops the old process and removes its temp patch dir.
    const switched = await connection.setConfigOption(opened.sessionId, 'effort', 'off')
    expect(switched.find((o) => o.id === 'effort')?.value).toBe('off')
    await expect(access(path.dirname(patchPaths[0]!))).rejects.toThrow()

    // Next turn spawns a fresh process with updated reasoningEffort and resumes the session.
    const turn2 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'second turn' }])
    await vi.waitFor(() => expect(procs).toHaveLength(2))
    await vi.waitFor(() =>
      expect(procs[1]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
    )
    patchContents.push(await readFile(patchPaths[1]!, 'utf8'))
    expect(patchContents[1]).toContain('reasoningEffort: "off"')
    expect(procs[1]!.received.find((m) => m.method === 'initialize')?.params).toEqual({
      cwd: '/repo',
      approvalRequests: true,
      provider: 'kettu_custom_reasoning',
      model: 'deepseek-r1',
      reasoningEffort: 'off',
      capabilities: { userQuestions: true },
    })
    expect(procs[1]!.received.find((m) => m.method === 'session/resume')?.params).toEqual({
      sessionId: opened.sessionId,
    })

    procs[1]!.notify('session.event', {
      sessionId: opened.sessionId,
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          turn: 2,
          step: 1,
          message: { id: 'a-eff-2', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    })
    procs[1]!.notify('session.event', {
      sessionId: opened.sessionId,
      event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    })
    await turn2

    // Resuming with a narrowed effort list carries effort down to the nearest supported tier.
    await connection.setConfigOption(opened.sessionId, 'effort', 'max')
    const resumed = await connection.resumeSession(opened.sessionId, '/repo', {
      providerLaunch: {
        ...launch,
        effortLevels: ['low', 'high'],
        dshProvider: {
          ...launch.dshProvider,
          models: [
            {
              id: 'deepseek-r1',
              name: 'DeepSeek R1',
              input: ['text', 'image'],
              reasoningEfforts: ['low', 'high'],
            },
          ],
        },
      },
    })
    expect(resumed.config.find((o) => o.id === 'effort')?.value).toBe('high')
    expect(resumed.config.find((o) => o.id === 'effort')?.choices?.map((c) => c.value)).toEqual([
      'low',
      'high',
    ])

    // Non-reasoning custom provider model whose id collides with a built-in model hides effort.
    const colliding = await connection.newSession('/repo', {
      providerLaunch: {
        env: {},
        effortLevels: [],
        dshProvider: {
          providerKey: 'kettu_plain',
          displayName: 'Plain',
          api: 'openai-completions',
          baseUrl: 'https://proxy.example.com/v1',
          model: 'deepseek-flash',
          authKind: 'bearer',
          apiKey: 'sk-plain',
          models: [{ id: 'deepseek-flash', name: 'Plain Flash', input: ['text'] }],
        },
      },
    })
    expect(colliding.config.some((o) => o.category === 'thought_level')).toBe(false)
    await expect(
      connection.setConfigOption(colliding.sessionId, 'effort', 'high'),
    ).rejects.toThrow()

    // Direct configOptions test with customEfforts overrides built-in model lookup.
    const builtInModels = [
      {
        value: 'deepseek-flash',
        provider: null,
        model: 'deepseek-flash',
        name: 'DeepSeek V4.1 Flash',
        group: 'DeepSeek',
        efforts: ['off', 'low', 'high', 'max'],
        effort: 'high',
      },
    ]
    expect(
      configOptions(
        {
          model: 'deepseek-flash',
          effort: null,
          customEfforts: [],
          preset: 'workspace-write',
          plan: false,
        },
        builtInModels,
      ).some((o) => o.category === 'thought_level'),
    ).toBe(false)
    expect(
      configOptions(
        {
          model: 'custom/model',
          effort: 'xhigh',
          customEfforts: ['low', 'xhigh', 'max'],
          preset: 'workspace-write',
          plan: false,
        },
        builtInModels,
      ).find((o) => o.category === 'thought_level'),
    ).toMatchObject({
      id: 'effort',
      value: 'xhigh',
      idleOnly: true,
      choices: [{ value: 'low' }, { value: 'xhigh' }, { value: 'max' }],
    })

    await connection.closeSession(opened.sessionId)
    await connection.closeSession(colliding.sessionId)
    connection.close()
  })

  it('starts unknown-reasoning provider models at high, hides reasoning:false, and preserves high across model switches (#14811)', async () => {
    const procs: ReturnType<typeof fakeDsh>[] = []
    const patchPaths: string[] = []
    const provider: ModelProvider = {
      id: 'relay',
      name: 'Relay',
      icon: 'custom',
      kind: 'custom',
      presetId: null,
      followPresetUpdates: false,
      isLocal: false,
      endpoints: { chat: 'https://relay.example.com/v1' },
      authKind: 'bearer',
      headers: {},
      key: { set: true, last4: '1234' },
      currency: null,
      balanceSpec: null,
      balance: null,
      budget: null,
      models: [
        {
          id: 'unknown-a',
          name: 'Unknown A',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'unknown-b',
          name: 'Unknown B',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'non-thinking',
          name: 'Non Thinking',
          contextWindow: 64_000,
          reasoning: false,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
      status: { state: 'connected', checkedAt: 1, latencyMs: 10, error: null },
      createdAt: 1,
      updatedAt: 1,
    }
    const launchFor = (model: string) =>
      buildSessionProviderLaunch({
        harnessId: 'deepseek',
        provider,
        binding: { providerId: provider.id, mainModel: model },
        protocol: 'chat',
        model,
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-relay',
      })

    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { DSH_HOME: '/nonexistent-dsh-home' },
      spawn: (request) => {
        const idx = request.args.indexOf('--patch')
        if (idx >= 0) patchPaths.push(request.args[idx + 1] ?? '')
        const p = fakeDsh()
        procs.push(p)
        return p.child
      },
      hooks: {
        log: () => {},
        traffic: () => {},
        ignored: () => {},
        account: () => {},
      },
    })

    // 1. Model without thinking metadata offers defaults and sends high in --patch and initialize.
    const opened = await connection.newSession('/repo', {
      providerLaunch: launchFor('unknown-a'),
    })
    const initialEffort = opened.config.find((o) => o.category === 'thought_level')
    expect(initialEffort?.choices?.map((c) => c.value)).toEqual(['off', 'low', 'high', 'max'])

    const picked = await connection.setConfigOption(opened.sessionId, 'effort', 'high')
    expect(picked.find((o) => o.id === 'effort')?.value).toBe('high')

    const turn1 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
    await vi.waitFor(() => expect(procs).toHaveLength(1))
    await vi.waitFor(() =>
      expect(procs[0]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
    )
    const patch1 = await readFile(patchPaths[0]!, 'utf8')
    expect(patch1).toContain('reasoningEffort: "high"')
    expect(procs[0]!.received.find((m) => m.method === 'initialize')?.params).toEqual({
      cwd: '/repo',
      approvalRequests: true,
      provider: 'kettu_relay',
      model: 'unknown-a',
      reasoningEffort: 'high',
      capabilities: { userQuestions: true },
    })
    procs[0]!.notify('session.event', {
      sessionId: opened.sessionId,
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: { id: 'a-14811-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    })
    procs[0]!.notify('session.event', {
      sessionId: opened.sessionId,
      event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    })
    await turn1

    // 2. Switching to another unknown-reasoning model that also has high preserves high.
    const resumed = await connection.resumeSession(opened.sessionId, '/repo', {
      providerLaunch: launchFor('unknown-b'),
    })
    expect(resumed.config.find((o) => o.id === 'effort')?.value).toBe('high')
    expect(resumed.config.find((o) => o.id === 'effort')?.choices?.map((c) => c.value)).toEqual([
      'off',
      'low',
      'high',
      'max',
    ])

    // Reopening after disconnect (as SessionManager.applyProviderSwitch does) sends model B at high.
    await connection.closeSession(opened.sessionId)
    const reopened = await connection.resumeSession(opened.sessionId, '/repo', {
      providerLaunch: launchFor('unknown-b'),
    })
    expect(reopened.config.find((o) => o.id === 'effort')?.choices?.map((c) => c.value)).toEqual([
      'off',
      'low',
      'high',
      'max',
    ])
    await connection.setConfigOption(opened.sessionId, 'effort', 'high')
    const turn2 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'second' }])
    await vi.waitFor(() => expect(procs).toHaveLength(2))
    await vi.waitFor(() =>
      expect(procs[1]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
    )
    const patch2 = await readFile(patchPaths[1]!, 'utf8')
    expect(patch2).toContain('model: "unknown-b"')
    expect(patch2).toContain('reasoningEffort: "high"')
    expect(procs[1]!.received.find((m) => m.method === 'initialize')?.params).toEqual({
      cwd: '/repo',
      approvalRequests: true,
      provider: 'kettu_relay',
      model: 'unknown-b',
      reasoningEffort: 'high',
      capabilities: { userQuestions: true },
    })
    procs[1]!.notify('session.event', {
      sessionId: opened.sessionId,
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          turn: 2,
          step: 1,
          message: { id: 'a-14811-2', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    })
    procs[1]!.notify('session.event', {
      sessionId: opened.sessionId,
      event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    })
    await turn2
    await connection.closeSession(opened.sessionId)

    // 3. Model marked as not thinking (reasoning: false) exposes no level and sends no reasoningEffort.
    const plain = await connection.newSession('/repo', {
      providerLaunch: launchFor('non-thinking'),
    })
    expect(plain.config.some((o) => o.category === 'thought_level')).toBe(false)
    await expect(connection.setConfigOption(plain.sessionId, 'effort', 'high')).rejects.toThrow()
    const plainTurn = connection.prompt(plain.sessionId, [{ type: 'text', text: 'plain' }])
    await vi.waitFor(() => expect(procs).toHaveLength(3))
    await vi.waitFor(() =>
      expect(procs[2]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
    )
    const patch3 = await readFile(patchPaths[2]!, 'utf8')
    expect(patch3).not.toContain('reasoningEffort:')
    expect(procs[2]!.received.find((m) => m.method === 'initialize')?.params).toEqual({
      cwd: '/repo',
      approvalRequests: true,
      provider: 'kettu_relay',
      model: 'non-thinking',
      capabilities: { userQuestions: true },
    })
    procs[2]!.notify('session.event', {
      sessionId: plain.sessionId,
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: { id: 'a-14811-3', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    })
    procs[2]!.notify('session.event', {
      sessionId: plain.sessionId,
      event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    })
    await plainTurn

    await connection.closeSession(plain.sessionId)
    connection.close()
  })
})

describe('dsh slash commands, skills, and session/query routing', () => {
  const tempDirs: string[] = []

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  function fakeDsh(
    onRequest?: (
      msg: { id: number; method: string; params?: unknown },
      notify: (method: string, params: unknown) => void,
    ) => unknown,
  ) {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const rawChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => {
        rawChild.exitCode = 0
        stdout.end()
        rawChild.emit('exit', 0, null)
        return true
      },
    })
    const child = rawChild as unknown as ChildProcess
    const received: { id?: number; method?: string; params?: unknown }[] = []
    const notify = (method: string, params: unknown): void => {
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    }
    let buf = ''
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line) as { id?: number; method?: string; params?: unknown }
        received.push(msg)
        if (msg.id !== undefined && msg.method !== undefined) {
          const result = onRequest?.({ id: msg.id, method: msg.method, params: msg.params }, notify)
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: result ?? {} })}\n`)
        }
      }
    })
    return { child, received, notify }
  }

  function makeThreadTarget(cwd: string, acpSessionId: string) {
    let thread: ThreadState = threadFromSnapshot({
      session: {
        id: 's-1',
        agentId: 'deepseek',
        projectPath: cwd,
        acpSessionId,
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
      context: () => ({
        thread,
        replaying: false,
        cancelling: false,
        scope,
        now: 1_000,
        nextId: () => `e:${++seq}`,
        sessionIdFor: () => null,
      }),
      apply: (output) => {
        thread = applyPatches(thread, output.patches)
      },
      requestPermission: async () => ({ optionId: 'allow-once' }),
      send: () => {},
      requeue: () => {},
      startMode: () => null,
    }
    return { target, state: () => thread }
  }

  it('publishes built-in commands and local/catalog skills on newSession, resumeSession, and skill-catalog events', async () => {
    const root = await makeTempDir('kettu-dsh-cmds-')
    const repo = path.join(root, 'repo')
    const dshHome = path.join(root, 'dsh-home')
    const agentsHome = path.join(root, 'agents-home')
    await mkdir(path.join(repo, '.dsh', 'skills', 'deploy'), { recursive: true })
    await writeFile(
      path.join(repo, '.dsh', 'skills', 'deploy', 'SKILL.md'),
      '---\nname: deploy\ndescription: Deploy the service\n---\n\nRun deploy.\n',
      'utf8',
    )
    await mkdir(path.join(dshHome, 'skills', 'hidden-skill'), { recursive: true })
    await writeFile(
      path.join(dshHome, 'skills', 'hidden-skill', 'SKILL.md'),
      '---\nname: hidden-skill\ndescription: Model only\nuser-invocable: false\n---\n',
      'utf8',
    )

    const proc = fakeDsh()
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: dshHome, DSH_AGENTS_HOME: agentsHome },
      spawn: () => proc.child,
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })

    const opened = await connection.newSession(repo, {
      providerLaunch: {
        env: {},
        dshProvider: {
          providerKey: 'kettu_custom',
          displayName: 'Custom',
          api: 'openai-completions',
          baseUrl: 'https://example.com/v1',
          model: 'deepseek-chat',
          authKind: 'bearer',
          apiKey: 'sk-test',
          models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text'] }],
        },
      },
    })
    const { target, state } = makeThreadTarget(repo, opened.sessionId)
    connection.register(opened.sessionId, target)

    expect(state().session.commands.map((c) => c.name)).toEqual([
      'compact',
      'plan',
      'goal',
      'permission',
      'deploy',
    ])
    expect(state().session.commands.find((c) => c.name === 'deploy')).toEqual({
      name: 'deploy',
      description: 'Deploy the service',
      kind: 'skill',
    })

    // Start the process with a normal prompt, then receive a runtime skill-catalog event.
    const turn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'hello' }])
    await vi.waitFor(() =>
      expect(proc.received.some((msg) => msg.method === 'session/prompt')).toBe(true),
    )
    proc.notify('session.event', {
      sessionId: opened.sessionId,
      event: {
        type: 'user/message',
        seq: 1,
        time: 1_000,
        data: {
          id: 'cat-1',
          role: 'user',
          content: [{ type: 'text', text: '<system-reminder>...</system-reminder>' }],
          source: {
            kind: 'skill-catalog',
            form: 'catalog',
            entries: [
              { name: 'dsh-doc', description: 'DeepSeek Harness docs' },
              { name: 'hidden-skill', description: 'Should stay filtered out' },
            ],
          },
        },
      },
    })
    proc.notify('session.event', {
      sessionId: opened.sessionId,
      event: {
        type: 'assistant/message',
        seq: 2,
        time: 1_001,
        data: {
          turn: 1,
          step: 1,
          message: { id: 'a-cat-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    })
    proc.notify('session.event', {
      sessionId: opened.sessionId,
      event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    })
    await turn

    expect(state().session.commands.map((c) => c.name)).toEqual([
      'compact',
      'plan',
      'goal',
      'permission',
      'deploy',
      'dsh-doc',
    ])

    // Hidden sessions do not emit commands.
    const hidden = await connection.newSession(repo, {
      hidden: 'titles',
      providerLaunch: {
        env: {},
        dshProvider: {
          providerKey: 'kettu_custom',
          displayName: 'Custom',
          api: 'openai-completions',
          baseUrl: 'https://example.com/v1',
          model: 'deepseek-chat',
          authKind: 'bearer',
          apiKey: 'sk-test',
          models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text'] }],
        },
      },
    })
    const hiddenTarget = makeThreadTarget(repo, hidden.sessionId)
    connection.register(hidden.sessionId, hiddenTarget.target)
    expect(hiddenTarget.state().session.commands).toEqual([])

    // Resumed sessions also publish commands and local skills immediately.
    const resumedTarget = makeThreadTarget(repo, 'kettu-resumed-1')
    connection.register('kettu-resumed-1', resumedTarget.target)
    await connection.resumeSession('kettu-resumed-1', repo, {
      providerLaunch: {
        env: {},
        dshProvider: {
          providerKey: 'kettu_custom',
          displayName: 'Custom',
          api: 'openai-completions',
          baseUrl: 'https://example.com/v1',
          model: 'deepseek-chat',
          authKind: 'bearer',
          apiKey: 'sk-test',
          models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text'] }],
        },
      },
    })
    expect(resumedTarget.state().session.commands.map((c) => c.name)).toEqual([
      'compact',
      'plan',
      'goal',
      'permission',
      'deploy',
    ])

    connection.close()
  })

  it('routes DSH built-in commands via session/query and keeps skills and prompts on session/prompt', async () => {
    const root = await makeTempDir('kettu-dsh-query-')
    let cmdSeq = 0
    let compactMode: 'compacted' | 'empty' | 'error' = 'compacted'
    const proc = fakeDsh((msg, notify) => {
      if (msg.method !== 'session/query') return {}
      const params = msg.params as {
        sessionId: string
        contentBlocks: { type: string; text?: string }[]
      }
      const text = params.contentBlocks[0]?.text ?? ''
      const commandId = `cmd-${++cmdSeq}`
      if (text === '/compact') {
        if (compactMode === 'compacted') {
          notify('session.event', {
            sessionId: params.sessionId,
            event: {
              type: 'compaction/start',
              seq: 1,
              time: 1,
              data: { compactionId: 'c1', turn: 1 },
            },
          })
          notify('session.event', {
            sessionId: params.sessionId,
            event: { type: 'compaction/end', seq: 2, time: 2, data: { compactionId: 'c1' } },
          })
          notify('session.query.completed', {
            sessionId: params.sessionId,
            commandId,
            finishReason: 'completed',
            finalResponse: 'Compacted 4 history items.',
          })
          return {
            kind: 'command',
            execution: {
              commandId,
              result: { kind: 'success', text: 'Compacted 4 history items.' },
            },
          }
        }
        if (compactMode === 'empty') {
          notify('session.query.completed', {
            sessionId: params.sessionId,
            commandId,
            finishReason: 'completed',
            finalResponse: 'No compactable history yet.',
          })
          return {
            kind: 'command',
            execution: {
              commandId,
              result: { kind: 'success', text: 'No compactable history yet.' },
            },
          }
        }
        notify('session.query.completed', {
          sessionId: params.sessionId,
          commandId,
          finishReason: 'error',
          finalResponse: 'Compaction busy.',
        })
        return {
          kind: 'command',
          execution: { commandId, result: { kind: 'error', text: 'Compaction busy.' } },
        }
      }
      if (text === '/goal') {
        notify('session.query.completed', {
          sessionId: params.sessionId,
          commandId,
          finishReason: 'completed',
          finalResponse: 'No goal is set.',
        })
        return {
          kind: 'command',
          execution: { commandId, result: { kind: 'success', text: 'No goal is set.' } },
        }
      }
      if (text.startsWith('/plan ')) {
        return {
          kind: 'command',
          execution: { commandId, result: { kind: 'success', text: 'Plan mode on.' } },
        }
      }
      return { kind: 'prompt', messageId: 'p-1' }
    })

    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: {
        HOME: root,
        DSH_HOME: path.join(root, 'dsh'),
        DSH_AGENTS_HOME: path.join(root, 'agents'),
      },
      spawn: () => proc.child,
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })

    const opened = await connection.newSession(root, {
      providerLaunch: {
        env: {},
        dshProvider: {
          providerKey: 'kettu_custom',
          displayName: 'Custom',
          api: 'openai-completions',
          baseUrl: 'https://example.com/v1',
          model: 'deepseek-chat',
          authKind: 'bearer',
          apiKey: 'sk-test',
          models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text'] }],
        },
      },
    })
    const { target, state } = makeThreadTarget(root, opened.sessionId)
    connection.register(opened.sessionId, target)

    // 1. /compact with actual compaction events renders divider without duplicate agent text.
    const compacted = await connection.prompt(opened.sessionId, [
      { type: 'text', text: '/compact' },
    ])
    expect(compacted.stopReason).toBe('end_turn')
    expect(proc.received.at(-1)?.method).toBe('session/query')
    expect(threadEntries(state()).map((e) => e.kind)).toEqual(['compaction'])

    // 2. /compact with nothing to compact surfaces the command text reply.
    compactMode = 'empty'
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/compact' }])
    expect(threadEntries(state()).at(-1)).toMatchObject({
      kind: 'agent',
      markdown: 'No compactable history yet.',
    })

    // 3. /compact error rejects so auto-compact can report failure instead of looping.
    compactMode = 'error'
    await expect(
      connection.prompt(opened.sessionId, [{ type: 'text', text: '/compact' }]),
    ).rejects.toThrow(/Compaction busy/)

    // 4. Synchronous /goal shows its reply and resolves immediately.
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/goal' }])
    expect(threadEntries(state()).at(-1)).toMatchObject({
      kind: 'agent',
      markdown: 'No goal is set.',
    })

    // 5. Turn-starting /plan <message> waits for session.query.completed without duplicating "Plan mode on.".
    const planTurn = connection.prompt(opened.sessionId, [
      { type: 'text', text: '/plan design API' },
    ])
    await vi.waitFor(() => expect(cmdSeq).toBe(5))
    proc.notify('session.event', {
      sessionId: opened.sessionId,
      event: { type: 'turn/start', seq: 10, time: 10, data: { turn: 1 } },
    })
    proc.notify('session.event', {
      sessionId: opened.sessionId,
      event: {
        type: 'assistant/message',
        seq: 11,
        time: 11,
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'a1',
            role: 'assistant',
            content: [{ type: 'text', text: 'Here is the plan.' }],
          },
        },
      },
    })
    proc.notify('session.event', {
      sessionId: opened.sessionId,
      event: {
        type: 'turn/end',
        seq: 12,
        time: 12,
        data: { turn: 1, reason: { kind: 'completed' } },
      },
    })
    proc.notify('session.query.completed', {
      sessionId: opened.sessionId,
      commandId: `cmd-${cmdSeq}`,
      finishReason: 'completed',
      finalResponse: 'Here is the plan.',
    })
    expect((await planTurn).stopReason).toBe('end_turn')
    expect(threadEntries(state()).at(-1)).toMatchObject({
      kind: 'agent',
      markdown: 'Here is the plan.',
    })

    // 6. Skill invocations stay on session/prompt.
    const skillTurn = connection.prompt(opened.sessionId, [
      { type: 'text', text: '/deploy staging' },
    ])
    await vi.waitFor(() => expect(proc.received.at(-1)?.method).toBe('session/prompt'))
    proc.notify('session.event', {
      sessionId: opened.sessionId,
      event: {
        type: 'assistant/message',
        seq: 13,
        time: 13,
        data: {
          turn: 2,
          step: 1,
          message: { id: 'a-skill-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    })
    proc.notify('session.event', {
      sessionId: opened.sessionId,
      event: {
        type: 'turn/end',
        seq: 14,
        time: 14,
        data: { turn: 2, reason: { kind: 'completed' } },
      },
    })
    await skillTurn

    connection.close()
  })

  function fakeLegacyDsh(errorCode: -32603 | -32601 = -32603) {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const rawChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => {
        if (rawChild.exitCode === null && rawChild.signalCode === null) {
          rawChild.exitCode = 0
          stdout.end()
          rawChild.emit('exit', 0, null)
        }
        return true
      },
    })
    const child = rawChild as unknown as ChildProcess
    const received: { id?: number; method?: string; params?: unknown }[] = []
    const notify = (method: string, params: unknown): void => {
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    }
    const exit = (code = 0): void => {
      if (rawChild.exitCode !== null || rawChild.signalCode !== null) return
      rawChild.exitCode = code
      stdout.end()
      rawChild.emit('exit', code, null)
    }
    let buf = ''
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line) as { id?: number; method?: string; params?: unknown }
        received.push(msg)
        if (msg.id !== undefined && msg.method !== undefined) {
          if (msg.method === 'session/query') {
            stdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code: errorCode,
                  message:
                    errorCode === -32601
                      ? 'Method not found'
                      : 'unknown DeepSeek Harness SDK runtime method: session/query',
                },
              })}\n`,
            )
            continue
          }
          const result =
            msg.method === 'initialize'
              ? { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } }
              : msg.method === 'session/prompt'
                ? { messageId: 'm-1' }
                : {}
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`)
        }
      }
    })
    return { child, received, notify, exit }
  }

  it('recovers across multi-turn restarts when the runtime rejects session/query as an unknown method (#7733)', async () => {
    const root = await makeTempDir('kettu-dsh-legacy-resume-')
    const repo = path.join(root, 'repo')
    const dshHome = path.join(root, 'dsh-home')
    const agentsHome = path.join(root, 'agents-home')
    await mkdir(path.join(repo, '.dsh', 'skills', 'deploy'), { recursive: true })
    await writeFile(
      path.join(repo, '.dsh', 'skills', 'deploy', 'SKILL.md'),
      '---\nname: deploy\ndescription: Deploy service\n---\n',
      'utf8',
    )

    const procs: ReturnType<typeof fakeLegacyDsh>[] = []
    const logs: string[] = []
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: dshHome, DSH_AGENTS_HOME: agentsHome },
      spawn: () => {
        const p = fakeLegacyDsh(-32603)
        procs.push(p)
        return p.child
      },
      hooks: {
        log: (_level, message) => logs.push(message),
        traffic: () => {},
        ignored: () => {},
        account: () => {},
      },
    })

    try {
      const opened = await connection.newSession(repo, {
        providerLaunch: {
          env: {},
          dshProvider: {
            providerKey: 'kettu_custom',
            displayName: 'Custom',
            api: 'openai-completions',
            baseUrl: 'https://example.com/v1',
            model: 'deepseek-chat',
            authKind: 'bearer',
            apiKey: 'sk-test',
            models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text'] }],
          },
        },
      })
      const { target, state } = makeThreadTarget(repo, opened.sessionId)
      connection.register(opened.sessionId, target)

      expect(connection.supportsCompact).toBe(true)
      expect(state().session.commands.map((c) => c.name)).toEqual([
        'compact',
        'plan',
        'goal',
        'permission',
        'deploy',
      ])

      // Round 1 works on a fresh session without touching session/query.
      const turn1 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'round 1' }])
      await vi.waitFor(() =>
        expect(procs[0]?.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      procs[0]!.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 1,
          time: 1,
          data: {
            turn: 1,
            step: 1,
            message: { id: 'a-r1', role: 'assistant', content: [{ type: 'text', text: 'r1 ok' }] },
          },
        },
      })
      procs[0]!.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 2,
          time: 2,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      })
      expect((await turn1).stopReason).toBe('end_turn')
      expect(procs[0]!.received.some((m) => m.method === 'session/query')).toBe(false)

      // Process exits between rounds (e.g. idle recycle or crash); round 2 resumes persisted session.
      procs[0]!.exit(0)
      const turn2 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'round 2' }])
      await vi.waitFor(() => expect(procs).toHaveLength(2))
      await vi.waitFor(() =>
        expect(procs[1]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      // Handshake hit session/query once, disabled it, and still proceeded cleanly to session/prompt.
      expect(procs[1]!.received.filter((m) => m.method === 'session/query')).toHaveLength(1)
      expect(procs[1]!.received.some((m) => m.method === 'session/resume')).toBe(true)
      procs[1]!.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 2,
          time: 2,
          data: {
            turn: 2,
            step: 1,
            message: { id: 'a-r2', role: 'assistant', content: [{ type: 'text', text: 'r2 ok' }] },
          },
        },
      })
      procs[1]!.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 3,
          time: 3,
          data: { turn: 2, reason: { kind: 'completed' } },
        },
      })
      expect((await turn2).stopReason).toBe('end_turn')

      // Built-in query commands are withdrawn (skills stay) and supportsCompact flips false.
      expect(connection.supportsCompact).toBe(false)
      expect(state().session.commands.map((c) => c.name)).toEqual(['deploy'])
      expect(logs.some((msg) => msg.includes('session/query'))).toBe(true)

      // Round 3 after another restart skips session/query completely.
      procs[1]!.exit(0)
      const turn3 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'round 3' }])
      await vi.waitFor(() => expect(procs).toHaveLength(3))
      await vi.waitFor(() =>
        expect(procs[2]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      expect(procs[2]!.received.some((m) => m.method === 'session/query')).toBe(false)
      procs[2]!.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 3,
          time: 3,
          data: {
            turn: 3,
            step: 1,
            message: { id: 'a-r3', role: 'assistant', content: [{ type: 'text', text: 'r3 ok' }] },
          },
        },
      })
      procs[2]!.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 4,
          time: 4,
          data: { turn: 3, reason: { kind: 'completed' } },
        },
      })
      expect((await turn3).stopReason).toBe('end_turn')

      // Switching permission preset does not call session/query; switching to plan rejects cleanly.
      const updated = await connection.setConfigOption(
        opened.sessionId,
        'mode',
        'danger-full-access',
      )
      expect(updated.find((opt) => opt.id === 'mode')?.value).toBe('danger-full-access')
      expect(procs[2]!.received.some((m) => m.method === 'session/query')).toBe(false)

      await expect(connection.setConfigOption(opened.sessionId, 'mode', 'plan')).rejects.toThrow(
        /session\/query/i,
      )

      // /compact rejects with an actionable error instead of forwarding literal "/compact" to the model.
      const promptsBefore = procs[2]!.received.filter((m) => m.method === 'session/prompt').length
      await expect(
        connection.prompt(opened.sessionId, [{ type: 'text', text: '/compact' }]),
      ).rejects.toThrow(/\/compact/)
      expect(procs[2]!.received.filter((m) => m.method === 'session/prompt')).toHaveLength(
        promptsBefore,
      )
    } finally {
      connection.close()
    }
  })

  it('disables session/query up front for known pre-0.2.2 runtimes and allows matching skills over session/prompt (#7733)', async () => {
    const root = await makeTempDir('kettu-dsh-old-version-')
    const repo = path.join(root, 'repo')
    const dshHome = path.join(root, 'dsh-home')
    const agentsHome = path.join(root, 'agents-home')
    await mkdir(path.join(repo, '.dsh', 'skills', 'goal'), { recursive: true })
    await writeFile(
      path.join(repo, '.dsh', 'skills', 'goal', 'SKILL.md'),
      '---\nname: goal\ndescription: Custom goal skill\n---\n',
      'utf8',
    )

    const procs: ReturnType<typeof fakeLegacyDsh>[] = []
    const connection = new DshConnection({
      def: DEEPSEEK,
      cliVersion: '0.2.1-rc.5',
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: dshHome, DSH_AGENTS_HOME: agentsHome },
      spawn: () => {
        const p = fakeLegacyDsh(-32603)
        procs.push(p)
        return p.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })

    try {
      const opened = await connection.newSession(repo, {
        providerLaunch: {
          env: {},
          dshProvider: {
            providerKey: 'kettu_custom',
            displayName: 'Custom',
            api: 'openai-completions',
            baseUrl: 'https://example.com/v1',
            model: 'deepseek-chat',
            authKind: 'bearer',
            apiKey: 'sk-test',
            models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text'] }],
          },
        },
      })
      const { target, state } = makeThreadTarget(repo, opened.sessionId)
      connection.register(opened.sessionId, target)

      expect(connection.supportsCompact).toBe(false)
      expect(state().session.commands).toEqual([
        { name: 'goal', description: 'Custom goal skill', kind: 'skill' },
      ])

      // Rejects /compact before even spawning a process.
      await expect(
        connection.prompt(opened.sessionId, [{ type: 'text', text: '/compact' }]),
      ).rejects.toThrow(/\/compact/)
      expect(procs).toHaveLength(0)

      // A skill named `goal` still runs via session/prompt when built-ins are disabled.
      const skillTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: '/goal ship' }])
      await vi.waitFor(() =>
        expect(procs[0]?.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      expect(procs[0]!.received.some((m) => m.method === 'session/query')).toBe(false)
      procs[0]!.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 1,
          time: 1,
          data: {
            turn: 1,
            step: 1,
            message: {
              id: 'a-goal-skill',
              role: 'assistant',
              content: [{ type: 'text', text: 'shipped' }],
            },
          },
        },
      })
      procs[0]!.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 2,
          time: 2,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      })
      expect((await skillTurn).stopReason).toBe('end_turn')
    } finally {
      connection.close()
    }
  })

  it('handles first-time session/query rejection during /compact, live mode switches, and plan handshakes (#7733)', async () => {
    const root = await makeTempDir('kettu-dsh-query-discover-')
    const dshHome = path.join(root, 'dsh-home')
    const agentsHome = path.join(root, 'agents-home')
    const providerLaunch = {
      env: {},
      dshProvider: {
        providerKey: 'kettu_custom',
        displayName: 'Custom',
        api: 'openai-completions' as const,
        baseUrl: 'https://example.com/v1',
        model: 'deepseek-chat',
        authKind: 'bearer' as const,
        apiKey: 'sk-test',
        models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text' as const] }],
      },
    }

    // 1. Runtime discovery during /compact (e.g. auto-compact after several turns).
    const compactProc = fakeLegacyDsh(-32603)
    const connCompact = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: dshHome, DSH_AGENTS_HOME: agentsHome },
      spawn: () => compactProc.child,
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })
    try {
      const opened = await connCompact.newSession(root, { providerLaunch })
      const { target, state } = makeThreadTarget(root, opened.sessionId)
      connCompact.register(opened.sessionId, target)

      await expect(
        connCompact.prompt(opened.sessionId, [{ type: 'text', text: '/compact' }]),
      ).rejects.toThrow(/\/compact/)
      expect(connCompact.supportsCompact).toBe(false)
      expect(state().session.commands).toEqual([])
      expect(compactProc.received.some((m) => m.method === 'session/prompt')).toBe(false)
    } finally {
      connCompact.close()
    }

    // 2. Runtime discovery during live mode switch with -32601: non-plan succeeds, plan reverts & rejects.
    const modeProc = fakeLegacyDsh(-32601)
    const connMode = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: dshHome, DSH_AGENTS_HOME: agentsHome },
      spawn: () => modeProc.child,
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })
    try {
      const opened = await connMode.newSession(root, { providerLaunch })
      const t1 = connMode.prompt(opened.sessionId, [{ type: 'text', text: 'hello' }])
      await vi.waitFor(() =>
        expect(modeProc.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      modeProc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 1,
          time: 1,
          data: {
            turn: 1,
            step: 1,
            message: { id: 'a-mode-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          },
        },
      })
      modeProc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 2,
          time: 2,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      })
      await t1

      const afterMode = await connMode.setConfigOption(opened.sessionId, 'mode', 'read-only')
      expect(afterMode.find((opt) => opt.id === 'mode')?.value).toBe('read-only')
      expect(connMode.supportsCompact).toBe(false)
    } finally {
      connMode.close()
    }

    // 3. Runtime discovery when entering plan mode on a live process reverts mode and rejects cleanly.
    const planLiveProc = fakeLegacyDsh(-32603)
    const connPlanLive = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: dshHome, DSH_AGENTS_HOME: agentsHome },
      spawn: () => planLiveProc.child,
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })
    try {
      const opened = await connPlanLive.newSession(root, { providerLaunch })
      const t1 = connPlanLive.prompt(opened.sessionId, [{ type: 'text', text: 'hello' }])
      await vi.waitFor(() =>
        expect(planLiveProc.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      planLiveProc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 1,
          time: 1,
          data: {
            turn: 1,
            step: 1,
            message: { id: 'a-plan-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          },
        },
      })
      planLiveProc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 2,
          time: 2,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      })
      await t1

      await expect(connPlanLive.setConfigOption(opened.sessionId, 'mode', 'plan')).rejects.toThrow(
        /\/plan/,
      )
      expect(connPlanLive.supportsCompact).toBe(false)
      // Mode reverted to workspace-write rather than remaining stuck in plan.
      const settled = await connPlanLive.setConfigOption(
        opened.sessionId,
        'mode',
        'workspace-write',
      )
      expect(settled.find((opt) => opt.id === 'mode')?.value).toBe('workspace-write')
    } finally {
      connPlanLive.close()
    }

    // 4. Pre-spawn plan mode hitting unknown session/query in handshake resets plan mode and emits config.
    const planHandshakeProcs: ReturnType<typeof fakeLegacyDsh>[] = []
    const connPlanHandshake = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: dshHome, DSH_AGENTS_HOME: agentsHome },
      spawn: () => {
        const p = fakeLegacyDsh(-32603)
        planHandshakeProcs.push(p)
        return p.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })
    try {
      const opened = await connPlanHandshake.newSession(root, { providerLaunch })
      const { target, state } = makeThreadTarget(root, opened.sessionId)
      connPlanHandshake.register(opened.sessionId, target)

      await connPlanHandshake.setConfigOption(opened.sessionId, 'mode', 'plan')
      await expect(
        connPlanHandshake.prompt(opened.sessionId, [{ type: 'text', text: 'plan task' }]),
      ).rejects.toThrow(/\/plan/)
      expect(connPlanHandshake.supportsCompact).toBe(false)
      expect(state().session.config.find((opt) => opt.id === 'mode')?.value).toBe('workspace-write')

      // Subsequent normal turn succeeds without calling session/query.
      const normalTurn = connPlanHandshake.prompt(opened.sessionId, [
        { type: 'text', text: 'normal task' },
      ])
      await vi.waitFor(() =>
        expect(planHandshakeProcs[1]?.received.some((m) => m.method === 'session/prompt')).toBe(
          true,
        ),
      )
      expect(planHandshakeProcs[1]!.received.some((m) => m.method === 'session/query')).toBe(false)
      planHandshakeProcs[1]!.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 1,
          time: 1,
          data: {
            turn: 1,
            step: 1,
            message: { id: 'a-ph-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          },
        },
      })
      planHandshakeProcs[1]!.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 2,
          time: 2,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      })
      expect((await normalTurn).stopReason).toBe('end_turn')
    } finally {
      connPlanHandshake.close()
    }
  })
})

describe('dsh process lifecycle races (#6336)', () => {
  const tempDirs: string[] = []

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  function fakeControllableDsh(options?: {
    delayClose?: boolean
    failInit?: boolean
    holdMethod?: {
      method: string
      gate: Promise<void>
      onEnter?: () => void
    }
    onRequest?: (
      msg: { id: number; method: string; params?: unknown },
      notify: (method: string, params: unknown) => void,
    ) => unknown
  }) {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    let killed = false
    const finishClose = (code = 0): void => {
      if (rawChild.exitCode !== null || rawChild.signalCode !== null) return
      rawChild.exitCode = code
      stdout.end()
      rawChild.emit('exit', code, null)
    }
    const rawChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => {
        killed = true
        if (!options?.delayClose) finishClose(0)
        return true
      },
    })
    const child = rawChild as unknown as ChildProcess
    const received: { id?: number; method?: string; params?: unknown; result?: unknown }[] = []
    const answers = new Map<number, (result: unknown) => void>()
    let reqId = 100
    const notify = (method: string, params: unknown): void => {
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    }
    const request = (method: string, params: unknown): Promise<unknown> => {
      const id = ++reqId
      return new Promise((resolve) => {
        answers.set(id, resolve)
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    }
    let buf = ''
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line) as {
          id?: number
          method?: string
          params?: unknown
          result?: unknown
        }
        received.push(msg)
        if (msg.method === undefined && msg.id !== undefined) {
          answers.get(msg.id)?.(msg.result)
          answers.delete(msg.id)
          continue
        }
        if (msg.id !== undefined && msg.method !== undefined) {
          const reply = () => {
            if (msg.method === 'initialize' && options?.failInit) {
              stdout.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'init boom' } })}\n`,
              )
              return
            }
            const result = options?.onRequest?.(
              { id: msg.id!, method: msg.method!, params: msg.params },
              notify,
            )
            stdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: result ?? {} })}\n`,
            )
          }
          if (options?.holdMethod && msg.method === options.holdMethod.method) {
            options.holdMethod.onEnter?.()
            void options.holdMethod.gate.then(reply)
            continue
          }
          reply()
        }
      }
    })
    return {
      child,
      received,
      notify,
      request,
      finishClose,
      isKilled: () => killed,
    }
  }

  function makeProviderLaunch() {
    return {
      env: {},
      dshProvider: {
        providerKey: 'kettu_custom',
        displayName: 'Custom',
        api: 'openai-completions' as const,
        baseUrl: 'https://example.com/v1',
        model: 'deepseek-chat',
        authKind: 'bearer' as const,
        apiKey: 'sk-test',
        models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text' as const] }],
      },
    }
  }

  describe('a slow start (#6095)', () => {
    afterEach(() => vi.useRealTimers())

    // Real I/O still runs between turns of the event loop; only the timers are fake.
    async function until(check: () => boolean): Promise<void> {
      const deadline = performance.now() + 10_000
      while (!check()) {
        if (performance.now() > deadline) throw new Error('timed out')
        await new Promise((resolve) => setImmediate(resolve))
      }
    }

    async function start(initialized: (startupTimeouts: (number | undefined)[]) => Promise<void>) {
      const root = await makeTempDir('kettu-dsh-slow-')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      let proc: ReturnType<typeof fakeControllableDsh> | undefined
      let initializing = false
      const connection = new DshConnection({
        def: DEEPSEEK,
        spec: {
          command: 'dsh',
          args: [],
          env: {},
          shell: false,
          display: { command: 'dsh', args: [], env: {} },
        },
        env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
        spawn: (req) => {
          const file = req.args[req.args.indexOf('--patch') + 1]!
          const gate = readFile(file, 'utf8').then((yaml) => {
            const timeouts = [...yaml.matchAll(/serverName: .*\n(?: +startupTimeoutMs: (\d+))?/g)]
            const ready = initialized(timeouts.map(([, ms]) => (ms ? Number(ms) : undefined)))
            initializing = true
            return ready
          })
          proc = fakeControllableDsh({ holdMethod: { method: 'initialize', gate } })
          return proc.child
        },
        hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
      })
      const slow = (name: string) => ({
        type: 'http' as const,
        name,
        url: 'http://127.0.0.1:1/mcp',
        headers: [],
      })
      const opened = await connection.newSession(root, {
        providerLaunch: makeProviderLaunch(),
        mcpServers: [slow('one'), slow('two'), slow('three')],
      })
      const outcome = connection
        .prompt(opened.sessionId, [{ type: 'text', text: 'go' }])
        .then(() => null)
        .catch((error: unknown) => error as Error)
      const sent = (method: string): boolean =>
        proc?.received.some((message) => message.method === method) === true
      await until(() => initializing && sent('initialize'))
      return { connection, outcome, sent, proc: proc! }
    }

    it('opens without several MCP servers that never answer', async () => {
      // As dsh does: servers start side by side, and one without a timeout holds `initialize`.
      const { outcome, sent, proc } = await start(async (timeouts) => {
        await Promise.all(
          timeouts.map(
            (ms) =>
              new Promise<void>((resolve) => {
                if (ms !== undefined) setTimeout(resolve, ms)
              }),
          ),
        )
      })
      await vi.advanceTimersByTimeAsync(20_000)
      await until(() => sent('session/prompt'))
      proc.finishClose()
      expect(await outcome).toBeInstanceOf(Error)
    })

    it('says a start that never finished timed out, not that dsh did not start', async () => {
      const { outcome, proc } = await start(() => new Promise(() => {}))
      await vi.advanceTimersByTimeAsync(60_000)
      expect((await outcome)?.message).toBe(
        'DeepSeek Harness started but did not finish initializing within 60 seconds',
      )
      proc.finishClose()
    })
  })

  it('keeps replacement turn, questions, and completedQueries intact when a stale process exits while still cleaning its temp patch dir', async () => {
    const root = await makeTempDir('kettu-dsh-stale-')
    const procs: ReturnType<typeof fakeControllableDsh>[] = []
    const patchFiles: string[] = []
    let spawnIndex = 0

    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: (req) => {
        const idx = req.args.indexOf('--patch')
        if (idx >= 0) patchFiles.push(req.args[idx + 1] ?? '')
        const current = spawnIndex++
        const p = fakeControllableDsh({
          delayClose: current === 0,
          failInit: current === 0,
          onRequest: (msg) => {
            if (msg.method === 'session/query') {
              return {
                kind: 'command',
                execution: {
                  commandId: 'cmd-p2',
                  result: { kind: 'success', text: 'P2 command ok' },
                },
              }
            }
            return {}
          },
        })
        procs.push(p)
        return p.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })

    const opened = await connection.newSession(root, { providerLaunch: makeProviderLaunch() })
    let resolveQuestion!: (answer: { optionId: string }) => void
    let questionAborted = false
    const scope = newTurnScope()
    const target: SessionTarget = {
      context: () =>
        ({
          thread: { session: { config: [] }, byId: {}, order: [] },
          replaying: false,
          cancelling: false,
          scope,
          now: 0,
          nextId: () => 'e-1',
          sessionIdFor: () => null,
        }) as unknown as ReturnType<SessionTarget['context']>,
      apply: () => {},
      requestPermission: (_req, signal) =>
        new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => {
            questionAborted = true
            reject(signal.reason)
          })
          resolveQuestion = resolve
        }),
      send: () => {},
      requeue: () => {},
      startMode: () => null,
    }
    connection.register(opened.sessionId, target)

    // P1 fails initialize, triggering stop(session, P1) whose close is delayed.
    await expect(
      connection.prompt(opened.sessionId, [{ type: 'text', text: 'first attempt' }]),
    ).rejects.toThrow(/init boom/)
    expect(procs).toHaveLength(1)
    const p1PatchDir = path.dirname(patchFiles[0]!)

    // P2 waits for P1 to finish exiting before spawning so write handles never overlap.
    const p2Turn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'live turn' }])
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(procs).toHaveLength(1)

    // Once P1 finishes closing, its temp patch dir is cleaned and P2 spawns cleanly.
    procs[0]!.finishClose(0)
    await vi.waitFor(async () => {
      await expect(access(p1PatchDir)).rejects.toThrow()
    })
    await vi.waitFor(() => expect(procs).toHaveLength(2))
    const p2 = procs[1]!
    await vi.waitFor(() =>
      expect(p2.received.some((m) => m.method === 'session/prompt')).toBe(true),
    )

    p2.notify('session.query.completed', {
      sessionId: opened.sessionId,
      commandId: 'cmd-p2',
      finishReason: 'completed',
      finalResponse: 'Buffered P2 reply',
    })
    const questionPromise = p2.request('user-question/ask', {
      requestId: 'q-p2',
      sessionId: opened.sessionId,
      questions: [
        {
          id: 'confirm',
          question: 'Proceed?',
          options: [{ label: 'Yes' }, { label: 'Keep planning' }],
          intent: { kind: 'plan-review', callId: 'call-p2-1', approve: 'Yes' },
        },
      ],
    })
    await vi.waitFor(() => expect(resolveQuestion).toBeTypeOf('function'))

    // Even if a stale process's exit callback fires late while P2 is active, P2's turn,
    // pending question, and buffered query completion remain intact while its folder is cleaned.
    const staleDir = await makeTempDir('kettu-dsh-stale-late-')
    type StaleInternal = {
      sessions: Map<string, unknown>
      exited: (session: unknown, proc: unknown) => void
    }
    const staleInternal = connection as unknown as StaleInternal
    staleInternal.exited(staleInternal.sessions.get(opened.sessionId), {
      child: { exitCode: 0, signalCode: null },
      hasExited: true,
      folder: staleDir,
      questions: new Map(),
      completedQueries: new Map(),
      cancelling: false,
    })
    await vi.waitFor(async () => {
      await expect(access(staleDir)).rejects.toThrow()
    })

    expect(questionAborted).toBe(false)
    resolveQuestion({ optionId: 'approve' })
    expect(await questionPromise).toEqual({ answers: [{ id: 'confirm', selected: ['Yes'] }] })

    p2.notify('session.event', {
      sessionId: opened.sessionId,
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: { id: 'a-p2-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    })
    p2.notify('session.event', {
      sessionId: opened.sessionId,
      event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    })
    expect((await p2Turn).stopReason).toBe('end_turn')

    // Buffered `cmd-p2` completion on P2 was NOT wiped by P1's exit.
    const cmdTurn = await connection.prompt(opened.sessionId, [{ type: 'text', text: '/goal' }])
    expect(cmdTurn.stopReason).toBe('end_turn')

    connection.close()
  })

  it('rejects active turn on unexpected exit and resolves detached turn once on cancel', async () => {
    const root = await makeTempDir('kettu-dsh-exit-')
    const procs: ReturnType<typeof fakeControllableDsh>[] = []
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: () => {
        const p = fakeControllableDsh()
        procs.push(p)
        return p.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })

    const opened = await connection.newSession(root, { providerLaunch: makeProviderLaunch() })

    // 1. Unexpected crash rejects the active turn.
    const crashTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'crash me' }])
    await vi.waitFor(() => expect(procs).toHaveLength(1))
    await vi.waitFor(() =>
      expect(procs[0]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
    )
    procs[0]!.finishClose(1)
    await expect(crashTurn).rejects.toThrow(/DeepSeek Harness exited mid-turn/)

    // 2. Intentional cancel detaches session.proc before exit, yet still resolves the turn as cancelled once.
    const cancelTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'cancel me' }])
    await vi.waitFor(() => expect(procs).toHaveLength(2))
    await vi.waitFor(() =>
      expect(procs[1]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
    )
    await connection.cancel(opened.sessionId)
    expect((await cancelTurn).stopReason).toBe('cancelled')

    connection.close()
  })

  it('deduplicates concurrent cold ready calls, clears failed startups for retry, and never publishes after close', async () => {
    const root = await makeTempDir('kettu-dsh-ready-')
    const procs: ReturnType<typeof fakeControllableDsh>[] = []
    const patchFiles: string[] = []
    let failFirst = false

    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: (req) => {
        const idx = req.args.indexOf('--patch')
        if (idx >= 0) patchFiles.push(req.args[idx + 1] ?? '')
        const p = fakeControllableDsh({ failInit: failFirst })
        procs.push(p)
        return p.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })

    const opened = await connection.newSession(root, { providerLaunch: makeProviderLaunch() })
    type InternalDsh = {
      sessions: Map<string, { proc: unknown; starting: unknown }>
      spawn: (session: unknown) => Promise<unknown>
      ready: (session: unknown) => Promise<unknown>
    }
    const internal = connection as unknown as InternalDsh
    const session = internal.sessions.get(opened.sessionId)!

    // 1. Concurrent cold ready() calls paused inside spawn() spawn only one process.
    const origSpawn = internal.spawn.bind(connection)
    let releaseSpawn!: () => void
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawn = resolve
    })
    let spawnCalls = 0
    const spawnSpy = vi.spyOn(internal, 'spawn').mockImplementation(async (s) => {
      spawnCalls++
      await spawnGate
      return await origSpawn(s)
    })

    const r1 = internal.ready(session)
    const r2 = internal.ready(session)
    await Promise.resolve()
    expect(spawnCalls).toBe(1)
    releaseSpawn()
    const [proc1, proc2] = await Promise.all([r1, r2])
    expect(proc1).toBe(proc2)
    expect(procs).toHaveLength(1)
    expect(session.starting).toBeNull()
    spawnSpy.mockRestore()

    // 2. Startup failure clears session.starting so a subsequent retry succeeds.
    await connection.closeSession(opened.sessionId)
    const openedRetry = await connection.newSession(root, { providerLaunch: makeProviderLaunch() })
    failFirst = true
    await expect(
      connection.prompt(openedRetry.sessionId, [{ type: 'text', text: 'fails' }]),
    ).rejects.toThrow(/init boom/)
    expect(internal.sessions.get(openedRetry.sessionId)?.starting).toBeNull()

    failFirst = false
    const retryTurn = connection.prompt(openedRetry.sessionId, [{ type: 'text', text: 'retries' }])
    await vi.waitFor(() => expect(procs).toHaveLength(3))
    await vi.waitFor(() =>
      expect(procs[2]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
    )
    procs[2]!.notify('session.event', {
      sessionId: openedRetry.sessionId,
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: { id: 'a-retry-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    })
    procs[2]!.notify('session.event', {
      sessionId: openedRetry.sessionId,
      event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    })
    expect((await retryTurn).stopReason).toBe('end_turn')

    // 3. Closing a session mid-startup never publishes the late process and cleans its folder.
    const openedClose = await connection.newSession(root, { providerLaunch: makeProviderLaunch() })
    const closeSession = internal.sessions.get(openedClose.sessionId)!
    let closeSpawnStarted!: () => void
    const closeSpawnWaiting = new Promise<void>((resolve) => {
      closeSpawnStarted = resolve
    })
    let resumeCloseSpawn!: () => void
    const closeSpawnGate = new Promise<void>((resolve) => {
      resumeCloseSpawn = resolve
    })
    const closeSpy = vi.spyOn(internal, 'spawn').mockImplementation(async (s) => {
      closeSpawnStarted()
      await closeSpawnGate
      return await origSpawn(s)
    })

    const pendingPrompt = connection.prompt(openedClose.sessionId, [
      { type: 'text', text: 'closing mid-start' },
    ])
    await closeSpawnWaiting
    await connection.closeSession(openedClose.sessionId)
    resumeCloseSpawn()
    await expect(pendingPrompt).rejects.toThrow(/stopped/i)
    expect(closeSession.proc).toBeNull()
    const latePatchDir = path.dirname(patchFiles.at(-1)!)
    await vi.waitFor(async () => {
      expect(procs.at(-1)!.isKilled()).toBe(true)
      await expect(access(latePatchDir)).rejects.toThrow()
    })
    closeSpy.mockRestore()

    connection.close()
  })

  it('aborts pending prompt when cancelled during cold start or resume ready() without dispatching session/prompt (#6925)', async () => {
    const root = await makeTempDir('kettu-dsh-cancel-ready-')
    const procs: ReturnType<typeof fakeControllableDsh>[] = []
    let nextHold: { method: string; gate: Promise<void>; onEnter?: () => void } | undefined

    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: () => {
        const holdMethod = nextHold
        nextHold = undefined
        const p = fakeControllableDsh({ ...(holdMethod ? { holdMethod } : {}) })
        procs.push(p)
        return p.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })

    try {
      // 1. Cold start: cancel while awaiting `initialize` settles immediately and never dispatches prompt.
      let enteredInit!: () => void
      const initEntered = new Promise<void>((resolve) => {
        enteredInit = resolve
      })
      let releaseInit!: () => void
      const initGate = new Promise<void>((resolve) => {
        releaseInit = resolve
      })
      nextHold = { method: 'initialize', gate: initGate, onEnter: enteredInit }

      const opened = await connection.newSession(root, { providerLaunch: makeProviderLaunch() })
      const coldPrompt = connection.prompt(opened.sessionId, [
        { type: 'text', text: 'cancel during cold start' },
      ])
      await initEntered
      await connection.cancel(opened.sessionId)
      expect(await coldPrompt).toEqual({ stopReason: 'cancelled', tokens: null, models: [] })

      releaseInit()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(procs).toHaveLength(1)
      expect(procs[0]!.received.filter((m) => m.method === 'session/prompt')).toEqual([])

      // Follow-up prompt reuses the warmed process and dispatches normally.
      const secondTurn = connection.prompt(opened.sessionId, [
        { type: 'text', text: 'after cold cancel' },
      ])
      await vi.waitFor(() =>
        expect(procs[0]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      expect(procs).toHaveLength(1)
      procs[0]!.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 1,
          time: 1,
          data: {
            turn: 1,
            step: 1,
            message: { id: 'a-cold-2', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          },
        },
      })
      procs[0]!.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      })
      expect((await secondTurn).stopReason).toBe('end_turn')

      // 2. Resume: cancel while awaiting `session/resume` settles immediately and never dispatches prompt.
      let enteredResume!: () => void
      const resumeEntered = new Promise<void>((resolve) => {
        enteredResume = resolve
      })
      let releaseResume!: () => void
      const resumeGate = new Promise<void>((resolve) => {
        releaseResume = resolve
      })
      nextHold = { method: 'session/resume', gate: resumeGate, onEnter: enteredResume }

      await connection.resumeSession('kettu-resumed-cancel', root, {
        providerLaunch: makeProviderLaunch(),
      })
      const resumedPrompt = connection.prompt('kettu-resumed-cancel', [
        { type: 'text', text: 'cancel during resume' },
      ])
      await resumeEntered
      await connection.cancel('kettu-resumed-cancel')
      expect(await resumedPrompt).toEqual({ stopReason: 'cancelled', tokens: null, models: [] })

      releaseResume()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(procs).toHaveLength(2)
      expect(procs[1]!.received.filter((m) => m.method === 'session/prompt')).toEqual([])

      // Subsequent prompt on the resumed session succeeds cleanly.
      const followUp = connection.prompt('kettu-resumed-cancel', [
        { type: 'text', text: 'after resume cancel' },
      ])
      await vi.waitFor(() =>
        expect(procs[1]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      procs[1]!.notify('session.event', {
        sessionId: 'kettu-resumed-cancel',
        event: {
          type: 'assistant/message',
          seq: 1,
          time: 1,
          data: {
            turn: 1,
            step: 1,
            message: {
              id: 'a-resumed-2',
              role: 'assistant',
              content: [{ type: 'text', text: 'ok' }],
            },
          },
        },
      })
      procs[1]!.notify('session.event', {
        sessionId: 'kettu-resumed-cancel',
        event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      })
      expect((await followUp).stopReason).toBe('end_turn')
    } finally {
      connection.close()
    }
  })
})

describe('dsh empty turn error surfacing (#7710)', () => {
  const tempDirs: string[] = []

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  function fakeDsh(
    onRequest?: (
      msg: { id: number; method: string; params?: unknown },
      notify: (method: string, params: unknown) => void,
    ) => unknown,
  ) {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const rawChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => {
        if (rawChild.exitCode === null && rawChild.signalCode === null) {
          rawChild.exitCode = 0
          stdout.end()
          rawChild.emit('exit', 0, null)
        }
        return true
      },
    })
    const child = rawChild as unknown as ChildProcess
    const received: { id?: number; method?: string; params?: unknown }[] = []
    const notify = (method: string, params: unknown): void => {
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    }
    const writeStderr = (text: string): void => {
      stderr.write(text)
    }
    let buf = ''
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line) as { id?: number; method?: string; params?: unknown }
        received.push(msg)
        if (msg.id !== undefined && msg.method !== undefined) {
          const result = onRequest?.({ id: msg.id, method: msg.method, params: msg.params }, notify)
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: result ?? {} })}\n`)
        }
      }
    })
    return { child, received, notify, writeStderr }
  }

  function makeProviderLaunch() {
    return {
      env: {},
      dshProvider: {
        providerKey: 'kettu_custom',
        displayName: 'Custom',
        api: 'openai-completions' as const,
        baseUrl: 'https://example.com/v1',
        model: 'deepseek-chat',
        authKind: 'bearer' as const,
        apiKey: 'sk-test',
        models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', input: ['text' as const] }],
      },
    }
  }

  function makeConnection(
    root: string,
    spawnProc: () => ReturnType<typeof fakeDsh>,
    logs: string[] = [],
  ) {
    return new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: () => spawnProc().child,
      hooks: {
        log: (_level, message) => logs.push(message),
        traffic: () => {},
        ignored: () => {},
        account: () => {},
      },
    })
  }

  it('rejects an empty first assistant turn with a clear fallback diagnostic and lets subsequent turns recover', async () => {
    const root = await makeTempDir('kettu-dsh-empty-fallback-')
    const proc = fakeDsh()
    const logs: string[] = []
    const connection = makeConnection(root, () => proc, logs)

    try {
      const opened = await connection.newSession(root, { providerLaunch: makeProviderLaunch() })

      // 1. No assistant/message emitted at all before turn/end(completed).
      const turn1 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'hello' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(1),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 2,
          time: 2,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      })
      await expect(turn1).rejects.toMatchObject({
        kind: 'agent_error',
        message: 'DeepSeek Harness ended the turn without a response.',
      })

      // 2. Whitespace-only assistant/message with no tool activity also rejects cleanly.
      const turn2 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'hello again' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(2),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/start', seq: 3, time: 3, data: { turn: 2 } },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 4,
          time: 4,
          data: {
            turn: 2,
            step: 1,
            message: {
              id: 'a-blank',
              role: 'assistant',
              content: [{ type: 'text', text: '   \n' }],
            },
          },
        },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 5,
          time: 5,
          data: { turn: 2, reason: { kind: 'completed' } },
        },
      })
      await expect(turn2).rejects.toMatchObject({
        kind: 'agent_error',
        message: 'DeepSeek Harness ended the turn without a response.',
      })

      // 3. Reasoning-only assistant/message with no visible text or tool calls surfaces reasoning-only diagnostic.
      const turn3 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'think only' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(3),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 6,
          time: 6,
          data: {
            turn: 3,
            step: 1,
            message: {
              id: 'a-think',
              role: 'assistant',
              content: [{ type: 'reasoning', text: 'Thinking through the question...' }],
            },
          },
        },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 7,
          time: 7,
          data: { turn: 3, reason: { kind: 'completed' } },
        },
      })
      await expect(turn3).rejects.toMatchObject({
        kind: 'agent_error',
        message: 'DeepSeek Harness finished reasoning without returning a response.',
      })

      // 4. Subsequent normal turn recovers cleanly on the same session.
      const turn4 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'now reply' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(4),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 8,
          time: 8,
          data: {
            turn: 4,
            step: 1,
            message: {
              id: 'a-ok',
              role: 'assistant',
              content: [{ type: 'text', text: 'Recovered.' }],
            },
          },
        },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 9,
          time: 9,
          data: { turn: 4, reason: { kind: 'completed' } },
        },
      })
      expect((await turn4).stopReason).toBe('end_turn')
      expect(logs.some((line) => line.includes('turn ended empty'))).toBe(true)
    } finally {
      connection.close()
    }
  })

  it('prefers captured upstream retry, notification, prompt-result, and stderr diagnostics on empty turns', async () => {
    const root = await makeTempDir('kettu-dsh-empty-diag-')
    let promptReply: unknown = { messageId: 'm-1' }
    const proc = fakeDsh((msg) => (msg.method === 'session/prompt' ? promptReply : {}))
    const connection = makeConnection(root, () => proc)

    try {
      const opened = await connection.newSession(root, { providerLaunch: makeProviderLaunch() })

      // 1. llm/retry 401 auth failure followed by empty completed turn preserves auth_required.
      const authTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'hi' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(1),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'llm/retry',
          seq: 1,
          time: 1,
          data: {
            retry: 1,
            maxRetries: 1,
            delayMs: 100,
            failure: { message: 'Invalid API key', code: 'AUTH', status: 401 },
          },
        },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 2,
          time: 2,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      })
      await expect(authTurn).rejects.toMatchObject({
        kind: 'auth_required',
        message: 'Invalid API key',
      })

      // 2. Error notification captured during turn surfaces on empty completion with status/code intact.
      const notifTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'quota check' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(2),
      )
      proc.notify('session.error', {
        sessionId: opened.sessionId,
        error: { message: 'Insufficient Balance', code: 'QUOTA', status: 402 },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 3,
          time: 3,
          data: { turn: 2, reason: { kind: 'completed' } },
        },
      })
      await expect(notifTurn).rejects.toMatchObject({
        kind: 'agent_error',
        message: 'Insufficient Balance',
        data: { code: 'QUOTA', status: 402 },
      })

      // 3. Stderr written during turn surfaces redacted detail while ignoring Cordis info logs.
      const stderrTurn = connection.prompt(opened.sessionId, [
        { type: 'text', text: 'stderr test' },
      ])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(3),
      )
      proc.writeStderr(
        '\x1b[32m2026-12-20 03:00:00 [I] sdk request started\x1b[0m\n' +
          '(node:1234) ExperimentalWarning: SQLite\n' +
          '\x1b[31mError: upstream 502 Bad Gateway (Bearer sk-1234567890abcdef123456)\x1b[0m\n',
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 4,
          time: 4,
          data: { turn: 3, reason: { kind: 'completed' } },
        },
      })
      await expect(stderrTurn).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(AgentRequestError)
        const err = error as AgentRequestError
        expect(err.kind).toBe('agent_error')
        expect(err.message).toContain('502 Bad Gateway')
        expect(err.message).not.toContain('sk-1234567890abcdef123456')
        expect(err.message).not.toContain('ExperimentalWarning')
        expect(err.message).not.toContain('[I] sdk request started')
        return true
      })

      // 4. Benign-only stderr (Cordis [I] / Node warning) falls back to the generic empty-reply message.
      const noiseTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'noise only' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(4),
      )
      proc.writeStderr(
        '2026-12-20 03:00:01 [I] cordis ready\n(node:1234) DeprecationWarning: test\n',
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 5,
          time: 5,
          data: { turn: 4, reason: { kind: 'completed' } },
        },
      })
      await expect(noiseTurn).rejects.toMatchObject({
        kind: 'agent_error',
        message: 'DeepSeek Harness ended the turn without a response.',
      })

      // 5. Explicit error payload returned from session/prompt rejects immediately.
      promptReply = {
        ok: false,
        error: { message: 'Rate limit exceeded', code: 'RATE_LIMIT', status: 429 },
      }
      await expect(
        connection.prompt(opened.sessionId, [{ type: 'text', text: 'prompt error' }]),
      ).rejects.toMatchObject({
        kind: 'agent_error',
        message: 'Rate limit exceeded',
        data: { code: 'RATE_LIMIT', status: 429 },
      })

      // 6. turn/end(error) with empty message falls back to captured retry detail.
      promptReply = { messageId: 'm-6' }
      const emptyErrTurn = connection.prompt(opened.sessionId, [
        { type: 'text', text: 'empty err' },
      ])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(6),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'llm/retry',
          seq: 6,
          time: 6,
          data: {
            retry: 1,
            delayMs: 50,
            failure: { message: 'Gateway timeout', code: 'TIMEOUT', status: 504 },
          },
        },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 7,
          time: 7,
          data: { turn: 6, reason: { kind: 'error', error: { message: '', code: 'UNKNOWN' } } },
        },
      })
      await expect(emptyErrTurn).rejects.toMatchObject({
        kind: 'agent_error',
        message: 'Gateway timeout',
        data: { code: 'TIMEOUT', status: 504 },
      })
    } finally {
      connection.close()
    }
  })

  it('surfaces cold-start error stderr on an empty first turn and clears it once a turn succeeds', async () => {
    const root = await makeTempDir('kettu-dsh-startup-stderr-')
    const proc = fakeDsh((msg) => {
      if (msg.method === 'initialize') {
        proc.writeStderr('2026-12-20 03:00:00 [E] provider init failed: missing credentials\n')
      }
      return {}
    })
    const connection = makeConnection(root, () => proc)

    try {
      const opened = await connection.newSession(root, { providerLaunch: makeProviderLaunch() })

      // Empty first turn picks up the cold-start error from stderr.
      const firstTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(1),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 1,
          time: 1,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      })
      await expect(firstTurn).rejects.toMatchObject({
        kind: 'agent_error',
        message: expect.stringContaining('provider init failed: missing credentials'),
      })

      // A successful turn clears pre-turn startup stderr so it never leaks into later turns.
      const okTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'second' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(2),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 2,
          time: 2,
          data: {
            turn: 2,
            step: 1,
            message: {
              id: 'a-2',
              role: 'assistant',
              content: [{ type: 'text', text: 'All good.' }],
            },
          },
        },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 3,
          time: 3,
          data: { turn: 2, reason: { kind: 'completed' } },
        },
      })
      expect((await okTurn).stopReason).toBe('end_turn')

      // A later empty turn without new stderr uses the generic message, not the old startup error.
      const laterEmpty = connection.prompt(opened.sessionId, [{ type: 'text', text: 'third' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(3),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 4,
          time: 4,
          data: { turn: 3, reason: { kind: 'completed' } },
        },
      })
      await expect(laterEmpty).rejects.toMatchObject({
        kind: 'agent_error',
        message: 'DeepSeek Harness ended the turn without a response.',
      })
    } finally {
      connection.close()
    }
  })

  it('does not misclassify text replies, tool-only turns, media replies, slash commands, or cancelled turns as errors', async () => {
    const root = await makeTempDir('kettu-dsh-no-false-pos-')
    let cmdSeq = 0
    const procs: ReturnType<typeof fakeDsh>[] = []
    const connection = makeConnection(root, () => {
      const p = fakeDsh((msg, notify) => {
        if (msg.method === 'session/query') {
          const commandId = `cmd-${++cmdSeq}`
          const params = msg.params as { sessionId: string; contentBlocks: { text?: string }[] }
          const text = params.contentBlocks[0]?.text ?? ''
          if (text.startsWith('/permission ')) {
            notify('session.query.completed', {
              sessionId: params.sessionId,
              commandId,
              finishReason: 'completed',
              finalResponse: '',
            })
            return { kind: 'command', execution: { commandId, result: { kind: 'success' } } }
          }
          if (text.startsWith('/plan ')) {
            return { kind: 'command', execution: { commandId, result: { kind: 'success' } } }
          }
        }
        return {}
      })
      procs.push(p)
      return p
    })

    try {
      const opened = await connection.newSession(root, { providerLaunch: makeProviderLaunch() })

      // 1. Normal text reply succeeds even if an earlier llm/retry fired during the turn.
      const textTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'say hi' }])
      await vi.waitFor(() => expect(procs).toHaveLength(1))
      const proc = procs[0]!
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(1),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'llm/retry',
          seq: 1,
          time: 1,
          data: {
            retry: 1,
            delayMs: 10,
            failure: { message: 'Temporary hiccup', code: 'TRANSIENT', status: 503 },
          },
        },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 2,
          time: 2,
          data: {
            turn: 1,
            step: 1,
            message: { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: 'Hi!' }] },
          },
        },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 3,
          time: 3,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      })
      expect((await textTurn).stopReason).toBe('end_turn')

      // 2. Tool-only turn (tool/call + tool/result, zero assistant text) succeeds.
      const toolTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'run echo' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(2),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'tool/call',
          seq: 4,
          time: 4,
          data: {
            turn: 2,
            step: 1,
            callId: 'c-1',
            name: 'bash',
            arguments: '{"command":"echo ok"}',
          },
        },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'tool/result',
          seq: 5,
          time: 5,
          data: {
            turn: 2,
            step: 1,
            message: {
              id: 'r-1',
              role: 'tool',
              toolCallId: 'c-1',
              content: [{ type: 'text', text: 'ok' }],
            },
          },
        },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 6,
          time: 6,
          data: { turn: 2, reason: { kind: 'completed' } },
        },
      })
      expect((await toolTurn).stopReason).toBe('end_turn')

      // 3. Media-only assistant reply succeeds.
      const mediaTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'draw chart' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(3),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 7,
          time: 7,
          data: {
            turn: 3,
            step: 1,
            message: {
              id: 'a-img',
              role: 'assistant',
              content: [
                {
                  type: 'image',
                  attachment: {
                    attachmentId: 'img-1',
                    mediaType: 'image/png',
                    bytes: 128,
                    width: 64,
                    height: 64,
                  },
                },
              ],
            },
          },
        },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 8,
          time: 8,
          data: { turn: 3, reason: { kind: 'completed' } },
        },
      })
      expect((await mediaTurn).stopReason).toBe('end_turn')

      // 4. Built-in silent slash command (/permission) succeeds without false positive.
      const slashTurn = await connection.prompt(opened.sessionId, [
        { type: 'text', text: '/permission read-only' },
      ])
      expect(slashTurn.stopReason).toBe('end_turn')

      // 5. Slash command starting a model turn that ends completely empty DOES surface an error.
      const emptyPlanTurn = connection.prompt(opened.sessionId, [
        { type: 'text', text: '/plan design api' },
      ])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/query')).toHaveLength(2),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/start', seq: 9, time: 9, data: { turn: 4 } },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 10,
          time: 10,
          data: { turn: 4, reason: { kind: 'completed' } },
        },
      })
      proc.notify('session.query.completed', {
        sessionId: opened.sessionId,
        commandId: `cmd-${cmdSeq}`,
        finishReason: 'completed',
        finalResponse: '',
      })
      await expect(emptyPlanTurn).rejects.toMatchObject({
        kind: 'agent_error',
        message: 'DeepSeek Harness ended the turn without a response.',
      })

      // 6. Server-aborted / interrupted empty turns resolve as cancelled, not errors.
      const abortedTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'abort me' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(4),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 11,
          time: 11,
          data: { turn: 5, reason: { kind: 'aborted', reason: { kind: 'user' } } },
        },
      })
      expect((await abortedTurn).stopReason).toBe('cancelled')

      // 7. Explicit non-end_turn stop reasons (max-tokens / blocked) resolve with their StopReason.
      const refusalTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'blocked' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(5),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 12,
          time: 12,
          data: { turn: 6, reason: { kind: 'blocked' } },
        },
      })
      expect((await refusalTurn).stopReason).toBe('refusal')

      // 8. User-cancelled empty turn via connection.cancel() resolves as cancelled, not an error.
      const userCancelTurn = connection.prompt(opened.sessionId, [
        { type: 'text', text: 'stop early' },
      ])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(6),
      )
      await connection.cancel(opened.sessionId)
      expect((await userCancelTurn).stopReason).toBe('cancelled')

      // 9. Agent-initiated background wakeup turn (`own: true`) with no output and no error ends quietly.
      const effects: { kind: string; phase?: string; error?: unknown }[] = []
      const scope = newTurnScope()
      connection.register(opened.sessionId, {
        context: () =>
          ({
            thread: { session: { config: [] }, byId: {}, order: [] },
            replaying: false,
            cancelling: false,
            scope,
            now: 0,
            nextId: () => 'e-1',
            sessionIdFor: () => null,
          }) as unknown as ReturnType<SessionTarget['context']>,
        apply: (output) => {
          for (const effect of output.effects) effects.push(effect)
        },
        requestPermission: async () => ({ optionId: 'allow-once' }),
        send: () => {},
        requeue: () => {},
        startMode: () => null,
      })
      const resumeTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'warm up' }])
      await vi.waitFor(() => expect(procs).toHaveLength(2))
      const proc2 = procs[1]!
      await vi.waitFor(() =>
        expect(proc2.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      proc2.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'assistant/message',
          seq: 1,
          time: 1,
          data: {
            turn: 1,
            step: 1,
            message: {
              id: 'a-warm',
              role: 'assistant',
              content: [{ type: 'text', text: 'ready' }],
            },
          },
        },
      })
      proc2.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 2,
          time: 2,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      })
      expect((await resumeTurn).stopReason).toBe('end_turn')

      proc2.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/start', seq: 3, time: 3, data: { turn: 2 } },
      })
      proc2.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 4,
          time: 4,
          data: { turn: 2, reason: { kind: 'completed' } },
        },
      })
      await vi.waitFor(() =>
        expect(effects.filter((e) => e.kind === 'agentTurn').map((e) => e.phase)).toEqual([
          'started',
          'ended',
        ]),
      )

      // 10. Agent-initiated turn (`own: true`) that observes an error event before empty end surfaces failure.
      proc2.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/start', seq: 5, time: 5, data: { turn: 3 } },
      })
      proc2.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'llm/error',
          seq: 6,
          time: 6,
          data: { message: 'Model overloaded', code: 'OVERLOADED', status: 503 },
        },
      })
      proc2.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 7,
          time: 7,
          data: { turn: 3, reason: { kind: 'completed' } },
        },
      })
      await vi.waitFor(() =>
        expect(effects.filter((e) => e.kind === 'agentTurn').map((e) => e.phase)).toEqual([
          'started',
          'ended',
          'started',
          'failed',
        ]),
      )
      expect(effects.at(-1)?.error).toMatchObject({
        kind: 'agent_error',
        message: 'Model overloaded',
        data: { code: 'OVERLOADED', status: 503 },
      })
    } finally {
      connection.close()
    }
  })

  it('handles collect empty turns, Cordis stderr filtering, nested status merging, and /compact boundaries', async () => {
    const root = await makeTempDir('kettu-dsh-empty-edges-')
    let cmdSeq = 0
    let promptHandler:
      | ((
          params: { sessionId: string },
          notify: (method: string, params: unknown) => void,
        ) => unknown)
      | null = null
    const proc = fakeDsh((msg, notify) => {
      if (msg.method === 'session/prompt' && promptHandler) {
        return promptHandler(msg.params as { sessionId: string }, notify)
      }
      if (msg.method === 'session/query') {
        const commandId = `cmd-${++cmdSeq}`
        const params = msg.params as { sessionId: string; contentBlocks: { text?: string }[] }
        const text = params.contentBlocks[0]?.text ?? ''
        if (text === '/compact') {
          return { kind: 'command', execution: { commandId, result: { kind: 'success' } } }
        }
      }
      return {}
    })
    const connection = makeConnection(root, () => proc)

    try {
      const opened = await connection.newSession(root, { providerLaunch: makeProviderLaunch() })

      // 1. turnError formats HTTP status when message is blank and code is UNKNOWN.
      expect(turnError({ message: '', code: 'UNKNOWN', status: 502 })).toMatchObject({
        kind: 'agent_error',
        message: 'HTTP 502',
        data: { code: 'UNKNOWN', status: 502 },
      })

      // 2. Outer status 401 paired with string error preserves auth_required.
      const nestedAuth = connection.prompt(opened.sessionId, [{ type: 'text', text: 'auth check' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(1),
      )
      proc.notify('session.error', {
        sessionId: opened.sessionId,
        error: 'Token expired',
        status: 401,
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 1,
          time: 1,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      })
      await expect(nestedAuth).rejects.toMatchObject({
        kind: 'auth_required',
        message: 'Token expired',
      })

      // 3. Cordis time-only [I]/[S] lines are filtered and [E] lines beat trailing benign lines.
      const cordisStderr = connection.prompt(opened.sessionId, [{ type: 'text', text: 'cordis' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(2),
      )
      proc.writeStderr(
        '03:00:00 [I] request queued\n' +
          '2026-12-20 03:00:01 [S] transport ready\n' +
          '03:00:02 [E] upstream HTTP 503 unavailable\n' +
          'flushing session cache\n' +
          'closing socket\n',
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 2,
          time: 2,
          data: { turn: 2, reason: { kind: 'completed' } },
        },
      })
      await expect(cordisStderr).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(AgentRequestError)
        const err = error as AgentRequestError
        expect(err.message).toContain('upstream HTTP 503 unavailable')
        expect(err.message).not.toContain('[I] request queued')
        expect(err.message).not.toContain('[S] transport ready')
        expect(err.message).not.toContain('closing socket')
        return true
      })

      // 4. Cancelled turn/end arriving before session/prompt resolves with an error stays cancelled.
      promptHandler = (params, notify) => {
        notify('session.event', {
          sessionId: params.sessionId,
          event: {
            type: 'turn/end',
            seq: 3,
            time: 3,
            data: { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } },
          },
        })
        return { ok: false, error: 'aborted' }
      }
      expect(
        (await connection.prompt(opened.sessionId, [{ type: 'text', text: 'cancel race' }]))
          .stopReason,
      ).toBe('cancelled')
      promptHandler = null

      // 5. collect() rejects on an empty turn instead of silently returning [].
      const emptyCollect = connection.collect(opened.sessionId, 'summarize')
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/prompt')).toHaveLength(4),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 4,
          time: 4,
          data: { turn: 4, reason: { kind: 'completed' } },
        },
      })
      await expect(emptyCollect).rejects.toMatchObject({
        kind: 'agent_error',
        message: 'DeepSeek Harness ended the turn without a response.',
      })

      // 6. Clean /compact with turn/start + compaction events succeeds; failed compaction surfaces error.
      const cleanCompact = connection.prompt(opened.sessionId, [{ type: 'text', text: '/compact' }])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/query')).toHaveLength(1),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/start', seq: 5, time: 5, data: { turn: 5 } },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'compaction/start',
          seq: 6,
          time: 6,
          data: { compactionId: 'c-clean', turn: 5 },
        },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'compaction/end', seq: 7, time: 7, data: { compactionId: 'c-clean' } },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'turn/end',
          seq: 8,
          time: 8,
          data: { turn: 5, reason: { kind: 'completed' } },
        },
      })
      proc.notify('session.query.completed', {
        sessionId: opened.sessionId,
        commandId: `cmd-${cmdSeq}`,
        finishReason: 'completed',
        finalResponse: '',
      })
      expect((await cleanCompact).stopReason).toBe('end_turn')

      const failedCompact = connection.prompt(opened.sessionId, [
        { type: 'text', text: '/compact' },
      ])
      await vi.waitFor(() =>
        expect(proc.received.filter((m) => m.method === 'session/query')).toHaveLength(2),
      )
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'compaction/start',
          seq: 9,
          time: 9,
          data: { compactionId: 'c-fail', turn: 6 },
        },
      })
      proc.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'compaction/end',
          seq: 10,
          time: 10,
          data: { compactionId: 'c-fail', error: { message: 'Summary request timed out' } },
        },
      })
      proc.notify('session.query.completed', {
        sessionId: opened.sessionId,
        commandId: `cmd-${cmdSeq}`,
        finishReason: 'completed',
        finalResponse: '',
      })
      await expect(failedCompact).rejects.toMatchObject({
        kind: 'agent_error',
        message: 'Summary request timed out',
      })
    } finally {
      connection.close()
    }
  })
})

describe('dsh write-handle ownership serialization (#8278)', () => {
  const tempDirs: string[] = []

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  function makeProviderLaunch(model = 'deepseek-chat') {
    return {
      env: {},
      dshProvider: {
        providerKey: 'kettu_custom',
        displayName: 'Custom',
        api: 'openai-completions' as const,
        baseUrl: 'https://example.com/v1',
        model,
        authKind: 'bearer' as const,
        apiKey: 'sk-test',
        models: [
          {
            id: model,
            name: 'DeepSeek Chat',
            input: ['text' as const],
            reasoningEfforts: ['off', 'high'],
          },
        ],
      },
    }
  }

  function createLockCheckedDsh(options: {
    procId: number
    activeWriters: Map<string, number>
    delayClose?: boolean
    signal?: AbortSignal
    holdMethod?: {
      method: string
      gate: Promise<void>
      onEnter?: () => void
    }
    onRequest?: (
      msg: { id: number; method: string; params?: unknown },
      notify: (method: string, params: unknown) => void,
    ) => { result?: unknown; error?: { code: number; message: string } } | undefined
  }) {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const ownedSessions = new Set<string>()
    let killed = false
    let signalAborted = false
    options.signal?.addEventListener(
      'abort',
      () => {
        signalAborted = true
      },
      { once: true },
    )

    const releaseLocks = (): void => {
      for (const sid of ownedSessions) {
        if (options.activeWriters.get(sid) === options.procId) {
          options.activeWriters.delete(sid)
        }
      }
      ownedSessions.clear()
    }

    const finishExit = (code = 0): void => {
      if (rawChild.exitCode !== null || rawChild.signalCode !== null) return
      releaseLocks()
      rawChild.exitCode = code
      if (!stdout.writableEnded) stdout.end()
      rawChild.emit('exit', code, null)
    }

    const rawChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => {
        killed = true
        if (!options.delayClose) finishExit(0)
        return true
      },
    })
    const child = rawChild as unknown as ChildProcess
    const received: { id?: number; method?: string; params?: unknown }[] = []
    const notify = (method: string, params: unknown): void => {
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    }

    const claimWrite = (sessionId: string): { code: number; message: string } | null => {
      const holder = options.activeWriters.get(sessionId)
      if (holder !== undefined && holder !== options.procId) {
        return {
          code: -32000,
          message: `session "${sessionId}" is already owned by an active write handle`,
        }
      }
      options.activeWriters.set(sessionId, options.procId)
      ownedSessions.add(sessionId)
      return null
    }

    let buf = ''
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line) as { id?: number; method?: string; params?: unknown }
        received.push(msg)
        if (msg.id === undefined || msg.method === undefined) continue
        const reply = (): void => {
          const custom = options.onRequest?.(
            { id: msg.id!, method: msg.method!, params: msg.params },
            notify,
          )
          if (custom?.error) {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: custom.error })}\n`)
            return
          }
          if (msg.method === 'session/resume' || msg.method === 'session/prompt') {
            const sid = (msg.params as { sessionId?: string } | undefined)?.sessionId
            if (sid) {
              const conflict = claimWrite(sid)
              if (conflict) {
                stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: conflict })}\n`)
                return
              }
            }
          }
          stdout.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: custom?.result ?? {} })}\n`,
          )
        }
        if (options.holdMethod && msg.method === options.holdMethod.method) {
          options.holdMethod.onEnter?.()
          void options.holdMethod.gate.then(() => {
            if (!stdout.writableEnded) reply()
          })
          continue
        }
        reply()
      }
    })

    return {
      child,
      stdin,
      stdout,
      received,
      notify,
      finishExit,
      isKilled: () => killed,
      isSignalAborted: () => signalAborted,
    }
  }

  function emitOkReply(
    proc: ReturnType<typeof createLockCheckedDsh>,
    sessionId: string,
    id: string,
  ): void {
    proc.notify('session.event', {
      sessionId,
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          turn: 1,
          step: 1,
          message: { id, role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
      },
    })
    proc.notify('session.event', {
      sessionId,
      event: {
        type: 'turn/end',
        seq: 2,
        time: 2,
        data: { turn: 1, reason: { kind: 'completed' } },
      },
    })
  }

  it('serializes retry after handshake failure following session/resume so write handles never overlap', async () => {
    const root = await makeTempDir('kettu-dsh-lock-handshake-')
    const activeWriters = new Map<string, number>()
    const procs: ReturnType<typeof createLockCheckedDsh>[] = []
    let spawnIndex = 0

    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: (req) => {
        const procId = ++spawnIndex
        const p = createLockCheckedDsh({
          procId,
          activeWriters,
          delayClose: procId === 1,
          signal: req.signal,
          onRequest: (msg) => {
            if (procId === 1 && msg.method === 'session/query') {
              return { error: { code: -32000, message: 'permission sync failed' } }
            }
            return undefined
          },
        })
        procs.push(p)
        return p.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })

    try {
      const sid = 'kettu-handshake-lock-1'
      await connection.resumeSession(sid, root, { providerLaunch: makeProviderLaunch() })

      // P1 acquires the write handle via session/resume, then fails during handshake session/query.
      await expect(connection.prompt(sid, [{ type: 'text', text: 'first send' }])).rejects.toThrow(
        /permission sync failed/,
      )
      expect(procs).toHaveLength(1)
      expect(activeWriters.get(sid)).toBe(1)

      // Immediate retry must wait until P1 actually exits and releases its write handle.
      const retryTurn = connection.prompt(sid, [{ type: 'text', text: 'retry send' }])
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(procs).toHaveLength(1)
      expect(procs[0]!.isSignalAborted()).toBe(true)
      expect(procs[0]!.isKilled()).toBe(true)

      // Once P1 exits and releases its write lock, P2 starts and resumes without conflict.
      procs[0]!.finishExit(0)
      await vi.waitFor(() => expect(procs).toHaveLength(2))
      await vi.waitFor(() =>
        expect(procs[1]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      expect(activeWriters.get(sid)).toBe(2)
      emitOkReply(procs[1]!, sid, 'a-retry-ok')
      expect((await retryTurn).stopReason).toBe('end_turn')
    } finally {
      for (const p of procs) p.finishExit(0)
      connection.close()
    }
  })

  it('kills an orphaned child and serializes retry when RPC closes before OS process exit', async () => {
    const root = await makeTempDir('kettu-dsh-lock-rpc-drop-')
    const activeWriters = new Map<string, number>()
    const procs: ReturnType<typeof createLockCheckedDsh>[] = []
    let spawnIndex = 0

    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: (req) => {
        const procId = ++spawnIndex
        const p = createLockCheckedDsh({
          procId,
          activeWriters,
          delayClose: procId === 1,
          signal: req.signal,
        })
        procs.push(p)
        return p.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })

    try {
      const sid = 'kettu-rpc-drop-1'
      await connection.resumeSession(sid, root, { providerLaunch: makeProviderLaunch() })
      const firstTurn = connection.prompt(sid, [{ type: 'text', text: 'hello' }])
      await vi.waitFor(() =>
        expect(procs[0]?.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      expect(activeWriters.get(sid)).toBe(1)

      // Stdout closes while P1's OS process has NOT exited yet (still holding the write handle).
      procs[0]!.stdout.end()
      await expect(firstTurn).rejects.toThrow(/DeepSeek Harness exited mid-turn/)
      await vi.waitFor(() => expect(procs[0]!.isSignalAborted()).toBe(true))
      expect(procs[0]!.isKilled()).toBe(true)
      expect(activeWriters.get(sid)).toBe(1)

      // Retry after re-resume waits until P1's OS process exits and releases the write handle.
      await connection.resumeSession(sid, root, { providerLaunch: makeProviderLaunch() })
      const retryTurn = connection.prompt(sid, [{ type: 'text', text: 'retry after drop' }])
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(procs).toHaveLength(1)

      procs[0]!.finishExit(0)
      await vi.waitFor(() => expect(procs).toHaveLength(2))
      await vi.waitFor(() =>
        expect(procs[1]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      expect(activeWriters.get(sid)).toBe(2)
      emitOkReply(procs[1]!, sid, 'a-drop-retry')
      expect((await retryTurn).stopReason).toBe('end_turn')
    } finally {
      for (const p of procs) p.finishExit(0)
      connection.close()
    }
  })

  it('serializes overlapping closeSession, resumeSession, prompt, and effort switch without double write handles', async () => {
    const root = await makeTempDir('kettu-dsh-lock-overlap-')
    const activeWriters = new Map<string, number>()
    const procs: ReturnType<typeof createLockCheckedDsh>[] = []
    let spawnIndex = 0

    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: (req) => {
        const procId = ++spawnIndex
        const p = createLockCheckedDsh({
          procId,
          activeWriters,
          delayClose: procId <= 2,
          signal: req.signal,
        })
        procs.push(p)
        return p.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })

    try {
      const sid = 'kettu-overlap-1'
      await connection.resumeSession(sid, root, { providerLaunch: makeProviderLaunch() })
      const turn1 = connection.prompt(sid, [{ type: 'text', text: 'turn 1' }])
      await vi.waitFor(() =>
        expect(procs[0]?.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      emitOkReply(procs[0]!, sid, 'a-1')
      expect((await turn1).stopReason).toBe('end_turn')

      // Start closeSession (delayed exit), issue a second concurrent closeSession, and immediately
      // re-resume + prompt before P1 exits.
      let firstCloseDone = false
      let secondCloseDone = false
      const close1 = connection.closeSession(sid).then(() => {
        firstCloseDone = true
      })
      const close2 = connection.closeSession(sid).then(() => {
        secondCloseDone = true
      })
      await vi.waitFor(() => expect(procs[0]!.isKilled()).toBe(true))
      expect(firstCloseDone).toBe(false)
      expect(secondCloseDone).toBe(false)

      await connection.resumeSession(sid, root, { providerLaunch: makeProviderLaunch() })
      const turn2 = connection.prompt(sid, [{ type: 'text', text: 'turn 2' }])
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(procs).toHaveLength(1)

      procs[0]!.finishExit(0)
      await Promise.all([close1, close2])
      expect(firstCloseDone).toBe(true)
      expect(secondCloseDone).toBe(true)

      await vi.waitFor(() => expect(procs).toHaveLength(2))
      await vi.waitFor(() =>
        expect(procs[1]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      emitOkReply(procs[1]!, sid, 'a-2')
      expect((await turn2).stopReason).toBe('end_turn')

      // Switching effort stops P2; the next prompt must wait until P2 finishes exiting.
      let effortDone = false
      const switchEffort = connection.setConfigOption(sid, 'effort', 'off').then(() => {
        effortDone = true
      })
      await vi.waitFor(() => expect(procs[1]!.isKilled()).toBe(true))
      expect(effortDone).toBe(false)
      procs[1]!.finishExit(0)
      await switchEffort
      expect(effortDone).toBe(true)

      const turn3 = connection.prompt(sid, [{ type: 'text', text: 'turn 3' }])
      await vi.waitFor(() => expect(procs).toHaveLength(3))
      await vi.waitFor(() =>
        expect(procs[2]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      emitOkReply(procs[2]!, sid, 'a-3')
      expect((await turn3).stopReason).toBe('end_turn')
    } finally {
      for (const p of procs) p.finishExit(0)
      connection.close()
    }
  })

  it('resumes at once in a new project folder and reports a session it does not have', async () => {
    const root = await makeTempDir('kettu-dsh-folder-moved-')
    const procs: ReturnType<typeof createLockCheckedDsh>[] = []
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: (req) => {
        const p = createLockCheckedDsh({
          procId: procs.length + 1,
          activeWriters: new Map(),
          signal: req.signal,
          onRequest: (msg) =>
            msg.method === 'session/resume'
              ? { error: { code: -32000, message: 'session "gone" not found' } }
              : undefined,
        })
        procs.push(p)
        return p.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })
    try {
      await expect(
        connection.resumeSession('gone', root, {
          providerLaunch: makeProviderLaunch(),
          folderMoved: true,
        }),
      ).rejects.toThrow('session "gone" not found')
      expect(procs[0]!.received.some((m) => m.method === 'session/prompt')).toBe(false)
    } finally {
      for (const p of procs) p.finishExit(0)
      connection.close()
    }
  })

  it('retries transient session/resume write-handle contention on the same process and stops cleanly when persistent', async () => {
    const root = await makeTempDir('kettu-dsh-lock-retry-')
    const activeWriters = new Map<string, number>()
    const procs: ReturnType<typeof createLockCheckedDsh>[] = []
    let spawnIndex = 0
    let transientFailuresLeft = 2
    let persistentExternalLock = false

    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: (req) => {
        const procId = ++spawnIndex
        const p = createLockCheckedDsh({
          procId,
          activeWriters,
          signal: req.signal,
          onRequest: (msg) => {
            if (msg.method === 'session/resume') {
              const sid = (msg.params as { sessionId?: string } | undefined)?.sessionId ?? ''
              if (persistentExternalLock || transientFailuresLeft > 0) {
                if (!persistentExternalLock) transientFailuresLeft--
                return {
                  error: {
                    code: -32000,
                    message: `session "${sid}" is already owned by an active write handle`,
                  },
                }
              }
            }
            return undefined
          },
        })
        procs.push(p)
        return p.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })

    try {
      // 1. Transient OS lock reap lag resolves on the same process without spawning a duplicate.
      const sid = 'kettu-transient-lock-1'
      await connection.resumeSession(sid, root, { providerLaunch: makeProviderLaunch() })
      const turn = connection.prompt(sid, [{ type: 'text', text: 'hello' }])
      await vi.waitFor(() =>
        expect(procs[0]?.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      expect(procs).toHaveLength(1)
      expect(procs[0]!.received.filter((m) => m.method === 'session/resume')).toHaveLength(3)
      emitOkReply(procs[0]!, sid, 'a-transient')
      expect((await turn).stopReason).toBe('end_turn')

      // 2. Persistent external holder exhausts bounded retries, surfaces the error, and kills proc.
      persistentExternalLock = true
      const sidExt = 'kettu-external-lock-1'
      await connection.resumeSession(sidExt, root, { providerLaunch: makeProviderLaunch() })
      await expect(connection.prompt(sidExt, [{ type: 'text', text: 'blocked' }])).rejects.toThrow(
        /already owned by an active write handle/,
      )
      await vi.waitFor(() => expect(procs[1]!.isKilled()).toBe(true))
    } finally {
      for (const p of procs) p.finishExit(0)
      connection.close()
    }
  })

  it('marks session persisted when first prompt is dispatched so mid-turn cancel resumes cleanly', async () => {
    const root = await makeTempDir('kettu-dsh-first-cancel-')
    const activeWriters = new Map<string, number>()
    const procs: ReturnType<typeof createLockCheckedDsh>[] = []
    let spawnIndex = 0

    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: (req) => {
        const procId = ++spawnIndex
        const p = createLockCheckedDsh({
          procId,
          activeWriters,
          signal: req.signal,
        })
        procs.push(p)
        return p.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })

    try {
      const opened = await connection.newSession(root, { providerLaunch: makeProviderLaunch() })
      const first = connection.prompt(opened.sessionId, [{ type: 'text', text: 'first turn' }])
      await vi.waitFor(() =>
        expect(procs[0]?.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      await connection.cancel(opened.sessionId)
      expect((await first).stopReason).toBe('cancelled')

      const second = connection.prompt(opened.sessionId, [{ type: 'text', text: 'retry turn' }])
      await vi.waitFor(() => expect(procs).toHaveLength(2))
      await vi.waitFor(() =>
        expect(procs[1]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      expect(procs[1]!.received.some((m) => m.method === 'session/resume')).toBe(true)
      emitOkReply(procs[1]!, opened.sessionId, 'a-second')
      expect((await second).stopReason).toBe('end_turn')
    } finally {
      for (const p of procs) p.finishExit(0)
      connection.close()
    }
  })

  it('aborts hosted spawn signal and waits for real OS child exit even when stdout closes early', async () => {
    const root = await makeTempDir('kettu-dsh-real-pid-exit-')
    const activeWriters = new Map<string, number>()
    const procs: ReturnType<typeof createLockCheckedDsh>[] = []
    let spawnIndex = 0
    let p1SignalCallback: (() => void) | null = null

    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: (req) => {
        const procId = ++spawnIndex
        const p = createLockCheckedDsh({
          procId,
          activeWriters,
          delayClose: procId === 1,
          signal: req.signal,
        })
        if (procId === 1) {
          // Simulate a real OS process supervised by HostedRun (numeric pid + signal-driven tree stop).
          Object.assign(p.child, { pid: 42424 })
          req.signal?.addEventListener(
            'abort',
            () => {
              p1SignalCallback = () => p.finishExit(0)
            },
            { once: true },
          )
        }
        procs.push(p)
        return p.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })

    try {
      const sid = 'kettu-real-pid-1'
      await connection.resumeSession(sid, root, { providerLaunch: makeProviderLaunch() })
      const turn1 = connection.prompt(sid, [{ type: 'text', text: 'first' }])
      await vi.waitFor(() =>
        expect(procs[0]?.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      emitOkReply(procs[0]!, sid, 'a-pid-1')
      expect((await turn1).stopReason).toBe('end_turn')

      // Close stdout early while child has NOT exited yet (as when transport closes ahead of OS exit).
      let closeSettled = false
      const closing = connection.closeSession(sid).then(() => {
        closeSettled = true
      })
      await vi.waitFor(() => expect(procs[0]!.isSignalAborted()).toBe(true))
      procs[0]!.stdout.end()
      await new Promise((resolve) => setTimeout(resolve, 30))
      // Must NOT resolve stop or call direct child.kill() prematurely before HostedRun's tree stop exits.
      expect(closeSettled).toBe(false)
      expect(procs[0]!.isKilled()).toBe(false)
      expect(activeWriters.get(sid)).toBe(1)

      // HostedRun's tree stop finishes exiting the child -> lock releases and closeSession resolves.
      expect(p1SignalCallback).toBeTypeOf('function')
      p1SignalCallback!()
      await closing
      expect(closeSettled).toBe(true)
      expect(activeWriters.has(sid)).toBe(false)
    } finally {
      for (const p of procs) p.finishExit(0)
      connection.close()
    }
  })

  it('aborts write-handle retry backoff immediately on closeSession and stops warming startup on effort switch', async () => {
    const root = await makeTempDir('kettu-dsh-abort-backoff-')
    const activeWriters = new Map<string, number>()
    const procs: ReturnType<typeof createLockCheckedDsh>[] = []
    let spawnIndex = 0
    let nextHold: { method: string; gate: Promise<void>; onEnter?: () => void } | undefined

    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: (req) => {
        const procId = ++spawnIndex
        const holdMethod = nextHold
        nextHold = undefined
        const p = createLockCheckedDsh({
          procId,
          activeWriters,
          signal: req.signal,
          ...(holdMethod ? { holdMethod } : {}),
          onRequest: (msg) => {
            if (procId === 1 && msg.method === 'session/resume') {
              const sid = (msg.params as { sessionId?: string } | undefined)?.sessionId ?? ''
              return {
                error: {
                  code: -32000,
                  message: `session "${sid}" is already owned by an active write handle`,
                },
              }
            }
            return undefined
          },
        })
        procs.push(p)
        return p.child
      },
      hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    })

    try {
      // 1. closeSession during ALREADY_OWNED retry backoff exits promptly without waiting full backoff.
      const sid1 = 'kettu-backoff-abort-1'
      await connection.resumeSession(sid1, root, { providerLaunch: makeProviderLaunch() })
      const blockedPrompt = connection.prompt(sid1, [{ type: 'text', text: 'blocked' }])
      const blockedResult = blockedPrompt.then(
        () => null,
        (error: unknown) => error,
      )
      await vi.waitFor(() =>
        expect(procs[0]?.received.some((m) => m.method === 'session/resume')).toBe(true),
      )
      const startedClose = Date.now()
      await connection.closeSession(sid1)
      const blockedError = await blockedResult
      expect(blockedError).toBeInstanceOf(Error)
      expect((blockedError as Error).message).toMatch(/stopped|already owned/i)
      expect(Date.now() - startedClose).toBeLessThan(500)
      expect(procs[0]!.isKilled()).toBe(true)

      // 2. Switching effort after cancelling a warming startup tears down the warming proc first.
      let releaseResume!: () => void
      const resumeHoldGate = new Promise<void>((resolve) => {
        releaseResume = resolve
      })
      let enteredResumeHold!: () => void
      const resumeEntered = new Promise<void>((resolve) => {
        enteredResumeHold = resolve
      })
      nextHold = { method: 'session/resume', gate: resumeHoldGate, onEnter: enteredResumeHold }
      const sid2 = 'kettu-effort-warm-2'
      await connection.resumeSession(sid2, root, { providerLaunch: makeProviderLaunch() })
      const warmingPrompt = connection.prompt(sid2, [{ type: 'text', text: 'warm' }])
      await resumeEntered
      await connection.cancel(sid2)
      expect((await warmingPrompt).stopReason).toBe('cancelled')

      // Switching effort while P2 is still in handshake must stop P2 before P3 can spawn.
      await connection.setConfigOption(sid2, 'effort', 'off')
      releaseResume()
      expect(procs[1]!.isKilled()).toBe(true)

      const afterEffort = connection.prompt(sid2, [{ type: 'text', text: 'after effort' }])
      await vi.waitFor(() => expect(procs).toHaveLength(3))
      await vi.waitFor(() =>
        expect(procs[2]!.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      emitOkReply(procs[2]!, sid2, 'a-after-effort')
      expect((await afterEffort).stopReason).toBe('end_turn')
    } finally {
      for (const p of procs) p.finishExit(0)
      connection.close()
    }
  })

  it('clamps invalid medium, xhigh, and none efforts in modelChoices and listedModelChoices (#12813)', () => {
    const routesWithMedium = mergeRoutes([
      [
        '- id: llm-deepseek',
        '  config:',
        '    reasoningEffort: medium',
        '- id: agent-default-model',
        '  config:',
        '    provider: deepseek-official',
        '    model: deepseek-flash',
        '    reasoningEffort: xhigh',
      ].join('\n'),
    ])
    const choices = modelChoices(routesWithMedium, 'deepseek-official')
    expect(choices.find((c) => c.value === 'deepseek-flash')?.effort).toBe('high')
    expect(choices.find((c) => c.value === 'deepseek-v4-pro')?.effort).toBe('low')

    const routesWithNone = mergeRoutes([
      [
        '- id: agent-default-model',
        '  config:',
        '    provider: deepseek-official',
        '    model: deepseek-flash',
        '    reasoningEffort: none',
      ].join('\n'),
    ])
    const listed = listedModelChoices(
      [
        {
          provider: 'deepseek-official',
          group: 'DeepSeek',
          model: 'deepseek-flash',
          name: 'DeepSeek V4.1 Flash',
          efforts: [
            { id: 'off', name: 'Off' },
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
            { id: 'max', name: 'Max' },
          ],
          effort: 'medium',
        },
      ],
      routesWithNone,
      'deepseek-official',
    )
    expect(listed[0]?.effort).toBe('off')

    const listedFallback = listedModelChoices(
      [
        {
          provider: 'deepseek-official',
          group: 'DeepSeek',
          model: 'deepseek-v4-pro',
          name: 'DeepSeek V4 Pro',
          efforts: [
            { id: 'off', name: 'Off' },
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
            { id: 'max', name: 'Max' },
          ],
          effort: 'medium',
        },
      ],
      routesWithNone,
      'deepseek-official',
    )
    expect(listedFallback[0]?.effort).toBe('low')
  })
})

describe('dsh 0.4.0 compatibility', () => {
  const tempDirs: string[] = []

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('silences 0.4 log-only events such as environment/change without reporting them ignored', async () => {
    const root = await makeTempDir('kettu-dsh-04-quiet-')
    const ignored: string[] = []
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const rawChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => {
        if (rawChild.exitCode === null) {
          rawChild.exitCode = 0
          stdout.end()
          rawChild.emit('exit', 0, null)
        }
        return true
      },
    })
    let buf = ''
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line) as { id?: number; method?: string }
        if (msg.id !== undefined) {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`)
        }
      }
    })
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: () => rawChild as unknown as ChildProcess,
      hooks: {
        log: () => {},
        traffic: () => {},
        ignored: (_sid, what) => ignored.push(what),
        account: () => {},
      },
    })

    try {
      const opened = await connection.newSession(root, {
        providerLaunch: {
          env: {},
          dshProvider: {
            providerKey: 'kettu_custom',
            displayName: 'Custom',
            api: 'openai-completions',
            baseUrl: 'https://example.com/v1',
            model: 'gpt-5',
            authKind: 'bearer',
            apiKey: 'sk-test',
            models: [{ id: 'gpt-5', name: 'GPT-5', input: ['text', 'image'] }],
          },
        },
      })
      let thread: ThreadState = threadFromSnapshot({
        session: {
          id: opened.sessionId,
          agentId: 'deepseek',
          projectPath: root,
          acpSessionId: opened.sessionId,
          status: 'ready',
          title: null,
          config: opened.config,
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
      connection.register(opened.sessionId, {
        context: () => ({
          thread,
          replaying: false,
          cancelling: false,
          scope,
          now: 1_000,
          nextId: () => `e:${++seq}`,
          sessionIdFor: () => null,
        }),
        apply: (output) => {
          thread = applyPatches(thread, output.patches)
        },
        requestPermission: async () => 'cancelled',
        send: () => {},
        requeue: () => {},
        startMode: () => null,
      })

      const turn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'hi' }])
      await vi.waitFor(() => expect(rawChild.listenerCount('exit')).toBeGreaterThan(0))
      const notifyEvent = (type: string, data: unknown) => {
        stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session.event',
            params: { sessionId: opened.sessionId, event: { type, seq: ++seq, time: 1, data } },
          })}\n`,
        )
      }
      notifyEvent('turn/start', { turn: 1 })
      notifyEvent('environment/change', { id: 'env-1' })
      notifyEvent('workspace-root/change', { cwd: root })
      notifyEvent('compaction/prune', {
        shadowedRange: { start: 1, end: 1 },
        shadowedSeqs: [1],
        shadowedTokenCount: 100,
      })
      notifyEvent('image/offload', { targets: [] })
      notifyEvent('goal/change', { active: false })
      notifyEvent('assistant/message', {
        turn: 1,
        step: 1,
        message: { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      })
      notifyEvent('turn/end', { turn: 1, reason: { kind: 'completed' } })

      expect((await turn).stopReason).toBe('end_turn')
      expect(ignored).toEqual([])
    } finally {
      connection.close()
    }
  })

  it('extracts 0.4 startup credential failure details and surfaces them on initialize and listing exits', async () => {
    const mode644Stderr = [
      'dsh: startup failed: 1 required plugin did not activate',
      '',
      'Failed plugins (1):',
      '  credentials (required)',
      '    Package: @deepseek-ai/dsh-credentials-local',
      '    Error: credentials-local: /tmp/home/.credentials.yaml is readable beyond its owner (mode 644); run "chmod 600 /tmp/home/.credentials.yaml" before starting again',
      '        at assertOwnerOnly (file:///dsh-credentials-local/lib/index.js:97:8)',
      '',
      'Plugins waiting for services (3):',
      '  Plugin            Missing services',
      '  authorization     credentials',
      '',
      'Full diagnostics: /tmp/home/logs/startup-1.log',
      '',
    ].join('\n')

    const badDocStderr = [
      'dsh: startup failed: 1 required plugin did not activate',
      '',
      'Failed plugins (1):',
      '  credentials (required)',
      '    Package: @deepseek-ai/dsh-credentials-local',
      '    CredentialsDocumentError: credentials-local: /tmp/home/.credentials.yaml declares version 99; this build reads version 1',
      '    Fix the file, or rename it to start with no saved credentials; sign-ins and API keys then need to be set up again.',
      '        at invalidCredentialsDocument (file:///dsh-credentials-local/lib/index.js:41:9)',
      '',
      'Full diagnostics: /tmp/home/logs/startup-2.log',
      '',
    ].join('\n')

    const invalidYamlStderr = [
      'dsh: startup failed: 1 required plugin did not activate',
      '',
      'Failed plugins (1):',
      '  credentials (required)',
      '    Package: @deepseek-ai/dsh-credentials-local',
      '    CredentialsDocumentError: credentials-local: invalid document at /tmp/home/.credentials.yaml: BAD_INDENT at line 2, column 1',
      '    Fix the file, or rename it to start with no saved credentials; sign-ins and API keys then need to be set up again.',
      '        at invalidCredentialsDocument (file:///dsh-credentials-local/lib/index.js:41:9)',
      '',
    ].join('\n')

    expect(extractDshStderrDetail(mode644Stderr, false)).toBe(
      'Error: /tmp/home/.credentials.yaml is readable beyond its owner (mode 644); run "chmod 600 /tmp/home/.credentials.yaml" before starting again',
    )
    expect(extractDshStderrDetail(badDocStderr, false)).toBe(
      'CredentialsDocumentError: /tmp/home/.credentials.yaml declares version 99; this build reads version 1\nFix the file, or rename it to start with no saved credentials; sign-ins and API keys then need to be set up again.',
    )
    expect(extractDshStderrDetail(invalidYamlStderr, false)).toBe(
      'CredentialsDocumentError: invalid document at /tmp/home/.credentials.yaml: BAD_INDENT at line 2, column 1\nFix the file, or rename it to start with no saved credentials; sign-ins and API keys then need to be set up again.',
    )
    expect(
      extractDshStderrDetail(
        'CredentialsDocumentError: credentials-local: /tmp/home/.credentials.yaml declares version 99; this build reads version 1',
        true,
      ),
    ).toBe(
      'CredentialsDocumentError: /tmp/home/.credentials.yaml declares version 99; this build reads version 1',
    )
    expect(
      extractDshStderrDetail(
        'CredentialsDocumentError: credentials-local: failed for sk-secretkey1234567890abcdef',
        true,
      ),
    ).toBe('CredentialsDocumentError: failed for <redacted>')

    const root = await makeTempDir('kettu-dsh-04-cred-exit-')
    const crashChild = (stderrText: string) => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const rawChild = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: () => true,
      })
      queueMicrotask(() => {
        stderr.write(stderrText)
        stderr.end()
        rawChild.exitCode = 1
        stdout.end()
        rawChild.emit('exit', 1, null)
        rawChild.emit('close', 1, null)
      })
      return rawChild as unknown as ChildProcess
    }

    // 1. readListing returns the redacted startup error from stderr on exit code 1.
    const listing = await readListing({
      cwd: root,
      spawn: () => crashChild(mode644Stderr),
    })
    await listing.exited
    expect(listing.models).toBeNull()
    expect(listing.error).toContain('chmod 600 /tmp/home/.credentials.yaml')

    // 2. DshConnection surfaces the credential startup error on hidden options probe and prompt initialize.
    const logged: string[] = []
    const connection = new DshConnection({
      def: DEEPSEEK,
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: path.join(root, 'dsh') },
      spawn: (req) => crashChild(req.args.includes('acp') ? badDocStderr : mode644Stderr),
      hooks: {
        log: (_level, msg) => logged.push(msg),
        traffic: () => {},
        ignored: () => {},
        account: () => {},
      },
    })
    try {
      await connection.initialize()
      await expect(connection.newSession(root, { hidden: 'options' })).rejects.toMatchObject({
        kind: 'agent_error',
        message: expect.stringContaining('declares version 99'),
      })
      expect(logged.some((entry) => entry.includes('declares version 99'))).toBe(true)

      const opened = await connection.newSession(root, {
        providerLaunch: {
          env: {},
          dshProvider: {
            providerKey: 'kettu_custom',
            displayName: 'Custom',
            api: 'openai-completions',
            baseUrl: 'https://example.com/v1',
            model: 'gpt-5',
            authKind: 'bearer',
            apiKey: 'sk-test',
            models: [{ id: 'gpt-5', name: 'GPT-5', input: ['text', 'image'] }],
          },
        },
      })
      await expect(
        connection.prompt(opened.sessionId, [{ type: 'text', text: 'hello' }]),
      ).rejects.toMatchObject({
        kind: 'agent_error',
        message: expect.stringContaining('chmod 600 /tmp/home/.credentials.yaml'),
      })
    } finally {
      connection.close()
    }
  })

  it('isolates both session persistence and json storages in listingRows away from DSH_HOME', () => {
    const own = path.join('/tmp', 'kettu-dsh-models-test')
    const parsed = parseDocument(listingRows(own)).toJS() as Array<{
      id: string
      config: Record<string, unknown>
    }>
    expect(parsed).toEqual([
      { id: 'acp', config: { provider: 'deepseek-official', model: 'kettu-model-list' } },
      { id: 'session-persistence-jsonl', config: { root: path.join(own, 'sessions') } },
      { id: 'storage-json', config: { root: path.join(own, 'storages') } },
    ])
  })

  it('uses --profile sdk-preset on 0.4.0-rc.1, discovers built-in and custom presets, injects preset patch, locks after start, and preserves on resume', async () => {
    const root = await makeTempDir('kettu-dsh-04-presets-')
    const home = path.join(root, 'dsh')
    await mkdir(path.join(home, 'profiles', 'sdk-preset'), { recursive: true })

    let dumpYaml = `
- id: agent-preset-registry
  name: '@deepseek-ai/dsh-agent-preset-registry'
  disabled: false
  config:
    default: standard
- id: preset-standard
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: standard
    order: 1
    plugins: []
- id: preset-ptc
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: ptc
    order: 3
    plugins: []
`
    const spawnedArgs: string[][] = []
    const patchContents: string[] = []
    const connection = new DshConnection({
      def: DEEPSEEK,
      cliVersion: '0.4.0-rc.1',
      spec: {
        command: 'dsh',
        args: [],
        env: {},
        shell: false,
        display: { command: 'dsh', args: [], env: {} },
      },
      env: { HOME: root, DSH_HOME: home },
      spawn: (req) => {
        spawnedArgs.push([...req.args])
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        const rawChild = Object.assign(new EventEmitter(), {
          stdin,
          stdout,
          stderr,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          kill: () => {
            if (rawChild.exitCode === null) {
              rawChild.exitCode = 0
              stdout.end()
              rawChild.emit('exit', 0, null)
              rawChild.emit('close', 0, null)
            }
            return true
          },
        })
        if (req.args.includes('--dump-config')) {
          queueMicrotask(() => {
            stdout.write(dumpYaml)
            stdout.end()
            stderr.end()
            rawChild.exitCode = 0
            rawChild.emit('exit', 0, null)
            rawChild.emit('close', 0, null)
          })
          return rawChild as unknown as ChildProcess
        }
        const patchIdx = req.args.indexOf('--patch')
        if (patchIdx >= 0 && req.args[patchIdx + 1]) {
          void readFile(req.args[patchIdx + 1]!, 'utf8')
            .then((text) => patchContents.push(text))
            .catch(() => {})
        }
        let buf = ''
        stdin.on('data', (chunk: Buffer) => {
          buf += chunk.toString()
          let nl: number
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim()
            buf = buf.slice(nl + 1)
            if (!line) continue
            const msg = JSON.parse(line) as {
              id?: number
              method?: string
              params?: { sessionId?: string }
            }
            if (msg.method === 'session/prompt' && msg.id !== undefined) {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`)
              const sid = msg.params?.sessionId ?? ''
              for (const [idx, event] of [
                { type: 'agent-preset/selected', data: { agentPreset: 'redteam' } },
                { type: 'turn/start', data: { turn: 1 } },
                {
                  type: 'assistant/message',
                  data: {
                    turn: 1,
                    step: 1,
                    message: {
                      id: 'a1',
                      role: 'assistant',
                      content: [{ type: 'text', text: 'ok' }],
                    },
                  },
                },
                { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
              ].entries()) {
                stdout.write(
                  `${JSON.stringify({
                    jsonrpc: '2.0',
                    method: 'session.event',
                    params: { sessionId: sid, event: { ...event, seq: idx + 1, time: 1 } },
                  })}\n`,
                )
              }
            } else if (msg.id !== undefined) {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`)
            }
          }
        })
        return rawChild as unknown as ChildProcess
      },
      hooks: {
        log: () => {},
        traffic: () => {},
        ignored: () => {},
        account: () => {},
      },
    })

    const providerLaunch = {
      env: {},
      dshProvider: {
        providerKey: 'kettu_custom',
        displayName: 'Custom',
        api: 'openai-completions' as const,
        baseUrl: 'https://example.com/v1',
        model: 'gpt-5',
        authKind: 'bearer' as const,
        apiKey: 'sk-test',
        models: [{ id: 'gpt-5', name: 'GPT-5', input: ['text' as const] }],
      },
    }

    try {
      const opened = await connection.newSession(root, { providerLaunch })
      // Permission mode and agent preset coexist as separate config options.
      expect(opened.config.find((o) => o.id === 'mode')?.value).toBe('workspace-write')
      const initialPreset = opened.config.find((o) => o.id === 'agent_preset')
      expect(initialPreset?.value).toBe('standard')
      expect(initialPreset?.locked).toBeUndefined()
      expect(initialPreset?.choices?.map((c) => c.value)).toEqual(['standard', 'ptc'])

      // Simulate user adding a custom preset without restarting Kettu.
      dumpYaml += `
- id: preset-redteam
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: redteam
    name: Red Team
    description: Custom red-team workflow
    order: 10
    plugins: []
`
      await writeFile(path.join(home, 'profiles', 'sdk-preset', 'cordis.patch.yml'), '# updated\n')

      const updated = await connection.setConfigOption(opened.sessionId, 'agent_preset', 'redteam')
      const presetOpt = updated.find((o) => o.id === 'agent_preset')
      expect(presetOpt?.value).toBe('redteam')
      expect(presetOpt?.choices).toContainEqual(
        expect.objectContaining({
          value: 'redteam',
          name: 'Red Team',
          description: 'Custom red-team workflow',
        }),
      )

      const turn = await connection.prompt(opened.sessionId, [{ type: 'text', text: 'hi' }])
      expect(turn.stopReason).toBe('end_turn')

      // Launched with `--profile sdk-preset` and `--patch` selecting `default: "redteam"`.
      const sessionSpawn = spawnedArgs.find(
        (args) => args.includes('--profile') && !args.includes('--dump-config'),
      )
      expect(sessionSpawn).toContain('sdk-preset')
      await vi.waitFor(() => expect(patchContents.length).toBeGreaterThan(0))
      expect(patchContents[0]).toContain('id: agent-preset-registry')
      expect(patchContents[0]).toContain('default: "redteam"')

      // After start, switching to a different preset is rejected while keeping same preset is a no-op.
      await expect(
        connection.setConfigOption(opened.sessionId, 'agent_preset', 'ptc'),
      ).rejects.toMatchObject({ kind: 'agent_error' })
      const same = await connection.setConfigOption(opened.sessionId, 'agent_preset', 'redteam')
      expect(same.find((o) => o.id === 'agent_preset')?.locked).toBe(true)

      // Resuming with saved `agentPreset` preserves it and keeps it locked.
      await connection.closeSession(opened.sessionId)
      const resumed = await connection.resumeSession(opened.sessionId, root, {
        providerLaunch,
        agentPreset: 'redteam',
      })
      const resumedPreset = resumed.config.find((o) => o.id === 'agent_preset')
      expect(resumedPreset?.value).toBe('redteam')
      expect(resumedPreset?.locked).toBe(true)
    } finally {
      connection.close()
    }
  })
})

describe('dsh background shell jobs (#14629)', () => {
  function setup(opts: { pid?: number; control?: ProcessControl }) {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const rawChild = Object.assign(new EventEmitter(), {
      pid: opts.pid,
      stdin,
      stdout,
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => {
        rawChild.exitCode = 0
        stdout.end()
        rawChild.emit('exit', 0, null)
        return true
      },
    })
    let buf = ''
    const received: { id?: number; method?: string }[] = []
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line) as { id?: number; method?: string }
        received.push(msg)
        if (msg.id !== undefined) {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`)
        }
      }
    })
    const notify = (method: string, params: unknown): void => {
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    }
    const connection = new DshConnection(
      {
        def: DEEPSEEK,
        spec: {
          command: 'dsh',
          args: [],
          env: {},
          shell: false,
          display: { command: 'dsh', args: [], env: {} },
        },
        env: { DSH_HOME: '/nonexistent-dsh-home' },
        platform: 'linux',
        spawn: () => rawChild as unknown as ChildProcess,
        hooks: { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
      },
      opts.control ? { processControl: opts.control } : undefined,
    )
    const makeTarget = () => {
      const taskUpdates: BackgroundTaskView[][] = []
      let state: ThreadState = threadFromSnapshot({
        session: {
          id: 's',
          agentId: 'deepseek',
          projectPath: '/repo',
          acpSessionId: 'kettu-1',
          status: 'running',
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
      let next = 0
      const target: SessionTarget = {
        context: () => ({
          thread: state,
          scope,
          now: Date.now(),
          replaying: false,
          cancelling: false,
          nextId: () => `e-${++next}`,
          sessionIdFor: () => null,
        }),
        apply: (out) => {
          state = applyPatches(state, out.patches)
          for (const effect of out.effects) {
            if (effect.kind === 'tasks') taskUpdates.push(effect.tasks)
          }
        },
        requestPermission: async () => 'cancelled',
        send: () => {},
        requeue: () => {},
        startMode: () => null,
      }
      return { target, taskUpdates }
    }
    return { connection, rawChild, received, notify, makeTarget }
  }

  async function startBgShell(
    h: ReturnType<typeof setup>,
    sessionId: string,
    callId: string,
    jobId: string,
    command: string,
    startedAt: number,
  ) {
    h.notify('session.event', {
      sessionId,
      event: {
        type: 'tool/call',
        data: {
          callId,
          name: 'bash',
          arguments: JSON.stringify({ command, run_in_background: true }),
        },
      },
    })
    h.notify('session.event', {
      sessionId,
      event: {
        type: 'job/registered',
        data: { jobId, kind: 'bash', label: jobId, startedAt, toolCall: { callId } },
      },
    })
  }

  function fakeControl(
    rows: ProcessRow[],
    opts?: {
      failKill?: boolean
      failError?: string
      ignoreSigterm?: boolean
      onDelay?: () => void | Promise<void>
    },
  ) {
    const signals: { target: number; signal: NodeJS.Signals | 0 }[] = []
    const dead = new Set<number>()
    let listCalls = 0
    const control: ProcessControl = {
      platform: 'linux',
      list: async () => rows.filter((r) => !dead.has(r.pid)),
      listWithCommand: async () => {
        listCalls++
        return rows.filter((r) => !dead.has(r.pid))
      },
      kill: (target, signal) => {
        signals.push({ target, signal })
        const pid = Math.abs(target)
        if (signal === 0) {
          if (dead.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
          return
        }
        if (opts?.failKill)
          throw Object.assign(new Error(opts.failError ?? 'EPERM'), { code: 'EPERM' })
        if (signal === 'SIGKILL' || (signal === 'SIGTERM' && !opts?.ignoreSigterm)) dead.add(pid)
      },
      taskkill: async () => {},
      delay: async () => {
        await opts?.onDelay?.()
      },
    }
    return { control, signals, getListCalls: () => listCalls }
  }

  it('stops a live background shell command in the dsh process tree', async () => {
    const startedAt = Date.now()
    const fc = fakeControl([
      { pid: 100, ppid: 1, pgid: 100, startedAt: startedAt - 500, command: 'dsh --profile sdk' },
      { pid: 200, ppid: 100, pgid: 200, startedAt: startedAt + 5, command: 'sleep 99' },
    ])
    const h = setup({ pid: 100, control: fc.control })
    try {
      const opened = await h.connection.newSession('/repo')
      const root = h.makeTarget()
      h.connection.register(opened.sessionId, root.target)
      const turn = h.connection.prompt(opened.sessionId, [{ type: 'text', text: 'run' }])
      await vi.waitFor(() =>
        expect(h.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      await startBgShell(h, opened.sessionId, 'c1', 'j1', 'sleep 99', startedAt)
      await vi.waitFor(() => expect(root.taskUpdates).toHaveLength(1))

      await h.connection.stopTask(opened.sessionId, 'j1')
      expect(fc.signals.some((s) => s.target === -200 && s.signal === 'SIGTERM')).toBe(true)
      expect(fc.signals.some((s) => Math.abs(s.target) === 100)).toBe(false)
      expect(root.taskUpdates.at(-1)).toMatchObject([
        { id: 'j1', status: 'stopped', summary: 'Stopped from board' },
      ])
      h.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      })
      await turn
    } finally {
      h.connection.close()
    }
  })

  it('reconciles missing processes and sessions without a live root', async () => {
    const startedAt = Date.now()
    const fc = fakeControl([
      { pid: 100, ppid: 1, pgid: 100, startedAt: startedAt - 500, command: 'dsh --profile sdk' },
    ])
    const h1 = setup({ pid: 100, control: fc.control })
    try {
      const opened = await h1.connection.newSession('/repo')
      const root = h1.makeTarget()
      h1.connection.register(opened.sessionId, root.target)
      const turn = h1.connection.prompt(opened.sessionId, [{ type: 'text', text: 'run' }])
      await vi.waitFor(() =>
        expect(h1.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      await startBgShell(h1, opened.sessionId, 'c1', 'j-miss', 'grep foo bar', startedAt)
      await vi.waitFor(() => expect(root.taskUpdates).toHaveLength(1))

      await h1.connection.stopTask(opened.sessionId, 'j-miss')
      expect(root.taskUpdates.at(-1)).toMatchObject([
        { id: 'j-miss', status: 'stopped', summary: 'Process had already exited' },
      ])
      h1.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      })
      await turn
    } finally {
      h1.connection.close()
    }

    const h2 = setup({ pid: undefined })
    try {
      const opened = await h2.connection.newSession('/repo')
      const root = h2.makeTarget()
      h2.connection.register(opened.sessionId, root.target)
      const turn = h2.connection.prompt(opened.sessionId, [{ type: 'text', text: 'run' }])
      await vi.waitFor(() =>
        expect(h2.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      await startBgShell(h2, opened.sessionId, 'c2', 'j-noroot', 'sleep 5', startedAt)
      await vi.waitFor(() => expect(root.taskUpdates).toHaveLength(1))

      await h2.connection.stopTask(opened.sessionId, 'j-noroot')
      expect(root.taskUpdates.at(-1)).toMatchObject([
        { id: 'j-noroot', status: 'stopped', summary: 'Process had already exited' },
      ])
      h2.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      })
      await turn
    } finally {
      h2.connection.close()
    }
  })

  it('rejects ambiguous matches, kill failures, unknown ids, and non-shell jobs', async () => {
    const startedAt = Date.now()
    const amb = fakeControl([
      { pid: 100, ppid: 1, pgid: 100, startedAt: startedAt - 500, command: 'dsh --profile sdk' },
      { pid: 200, ppid: 100, pgid: 200, startedAt: startedAt + 5, command: 'sleep 99' },
      { pid: 201, ppid: 100, pgid: 201, startedAt: startedAt + 5, command: 'sleep 99' },
    ])
    const h1 = setup({ pid: 100, control: amb.control })
    try {
      const opened = await h1.connection.newSession('/repo')
      const root = h1.makeTarget()
      h1.connection.register(opened.sessionId, root.target)
      const turn = h1.connection.prompt(opened.sessionId, [{ type: 'text', text: 'run' }])
      await vi.waitFor(() =>
        expect(h1.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      await startBgShell(h1, opened.sessionId, 'c1', 'j-amb', 'sleep 99', startedAt)
      h1.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'tool/call',
          data: { callId: 'c2', name: 'monitor', arguments: '{"run_in_background":true}' },
        },
      })
      h1.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'job/registered',
          data: {
            jobId: 'j-other',
            kind: 'other',
            label: 'watch',
            startedAt,
            toolCall: { callId: 'c2' },
          },
        },
      })
      await vi.waitFor(() => expect(root.taskUpdates).toHaveLength(2))

      await expect(h1.connection.stopTask(opened.sessionId, 'unknown')).rejects.toBeInstanceOf(
        AgentRequestError,
      )
      await expect(h1.connection.stopTask(opened.sessionId, 'j-other')).rejects.toBeInstanceOf(
        AgentRequestError,
      )
      await expect(h1.connection.stopTask(opened.sessionId, 'j-amb')).rejects.toBeInstanceOf(
        AgentRequestError,
      )
      expect(amb.signals).toHaveLength(0)
      h1.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      })
      await turn
    } finally {
      h1.connection.close()
    }

    const failed = fakeControl(
      [
        { pid: 100, ppid: 1, pgid: 100, startedAt: startedAt - 500, command: 'dsh --profile sdk' },
        { pid: 200, ppid: 100, pgid: 200, startedAt: startedAt + 5, command: 'sleep 99' },
      ],
      { failKill: true },
    )
    const h2 = setup({ pid: 100, control: failed.control })
    try {
      const opened = await h2.connection.newSession('/repo')
      const root = h2.makeTarget()
      h2.connection.register(opened.sessionId, root.target)
      const turn = h2.connection.prompt(opened.sessionId, [{ type: 'text', text: 'run' }])
      await vi.waitFor(() =>
        expect(h2.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      await startBgShell(h2, opened.sessionId, 'c1', 'j-fail', 'sleep 99', startedAt)
      await vi.waitFor(() => expect(root.taskUpdates).toHaveLength(1))

      await expect(h2.connection.stopTask(opened.sessionId, 'j-fail')).rejects.toBeInstanceOf(
        AgentRequestError,
      )
      h2.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      })
      await turn
    } finally {
      h2.connection.close()
    }
  })

  it('settles root and child background jobs when the dsh process exits', async () => {
    const startedAt = Date.now()
    const h = setup({ pid: 100 })
    try {
      const opened = await h.connection.newSession('/repo')
      const root = h.makeTarget()
      const child = h.makeTarget()
      h.connection.register(opened.sessionId, root.target)
      h.connection.register('sub-bg', child.target)
      const turn = h.connection.prompt(opened.sessionId, [{ type: 'text', text: 'run' }])
      await vi.waitFor(() =>
        expect(h.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      h.notify('subagent.started', { parentSessionId: opened.sessionId, childSessionId: 'sub-bg' })
      await startBgShell(h, opened.sessionId, 'c1', 'j-root', 'sleep 30', startedAt)
      await startBgShell(h, 'sub-bg', 'c2', 'j-child', 'sleep 40', startedAt)
      await vi.waitFor(() => {
        expect(root.taskUpdates).toHaveLength(1)
        expect(child.taskUpdates).toHaveLength(1)
      })

      h.rawChild.kill()
      await expect(turn).rejects.toBeInstanceOf(AgentRequestError)
      await vi.waitFor(() => {
        expect(root.taskUpdates.at(-1)).toMatchObject([
          { id: 'j-root', status: 'stopped', summary: 'Process had already exited' },
        ])
        expect(child.taskUpdates.at(-1)).toMatchObject([
          { id: 'j-child', status: 'stopped', summary: 'Process had already exited' },
        ])
      })
    } finally {
      h.connection.close()
    }
  })

  it('preserves user stop status when job/settled arrives after or during stopTask', async () => {
    const startedAt = Date.now()
    const after = fakeControl([
      { pid: 100, ppid: 1, pgid: 100, startedAt: startedAt - 500, command: 'dsh --profile sdk' },
      { pid: 200, ppid: 100, pgid: 200, startedAt: startedAt + 5, command: 'sleep 99' },
    ])
    const h1 = setup({ pid: 100, control: after.control })
    try {
      const opened = await h1.connection.newSession('/repo')
      const root = h1.makeTarget()
      h1.connection.register(opened.sessionId, root.target)
      const turn = h1.connection.prompt(opened.sessionId, [{ type: 'text', text: 'run' }])
      await vi.waitFor(() =>
        expect(h1.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      await startBgShell(h1, opened.sessionId, 'c1', 'j-after', 'sleep 99', startedAt)
      await vi.waitFor(() => expect(root.taskUpdates).toHaveLength(1))

      await h1.connection.stopTask(opened.sessionId, 'j-after')
      const countAfterStop = root.taskUpdates.length
      h1.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'job/settled',
          data: {
            jobId: 'j-after',
            kind: 'bash',
            label: 'j-after',
            status: 'failed',
            finishedAt: startedAt + 50,
            detail: 'signal 15',
          },
        },
      })
      h1.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      })
      await turn
      expect(root.taskUpdates).toHaveLength(countAfterStop)
      expect(root.taskUpdates.at(-1)).toMatchObject([
        { id: 'j-after', status: 'stopped', summary: 'Stopped from board' },
      ])
    } finally {
      h1.connection.close()
    }

    let fired = false
    let sessionId = ''
    let rootRef: ReturnType<ReturnType<typeof setup>['makeTarget']> | null = null
    let h2Ref: ReturnType<typeof setup> | null = null
    const during = fakeControl(
      [
        { pid: 100, ppid: 1, pgid: 100, startedAt: startedAt - 500, command: 'dsh --profile sdk' },
        { pid: 201, ppid: 100, pgid: 201, startedAt: startedAt + 5, command: 'sleep 98' },
      ],
      {
        ignoreSigterm: true,
        onDelay: async () => {
          if (fired || !h2Ref || !rootRef) return
          fired = true
          h2Ref.notify('session.event', {
            sessionId,
            event: {
              type: 'job/settled',
              data: {
                jobId: 'j-during',
                kind: 'bash',
                label: 'j-during',
                status: 'failed',
                finishedAt: startedAt + 123,
                detail: 'signal 15',
              },
            },
          })
          await vi.waitFor(() => expect(rootRef!.taskUpdates.at(-1)?.[0]?.status).toBe('failed'))
        },
      },
    )
    const h2 = setup({ pid: 100, control: during.control })
    h2Ref = h2
    try {
      const opened = await h2.connection.newSession('/repo')
      sessionId = opened.sessionId
      const root = h2.makeTarget()
      rootRef = root
      h2.connection.register(opened.sessionId, root.target)
      const turn = h2.connection.prompt(opened.sessionId, [{ type: 'text', text: 'run' }])
      await vi.waitFor(() =>
        expect(h2.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      await startBgShell(h2, opened.sessionId, 'c2', 'j-during', 'sleep 98', startedAt)
      await vi.waitFor(() => expect(root.taskUpdates).toHaveLength(1))

      await h2.connection.stopTask(opened.sessionId, 'j-during')
      expect(fired).toBe(true)
      expect(root.taskUpdates.at(-1)).toMatchObject([
        {
          id: 'j-during',
          status: 'stopped',
          endedAt: startedAt + 123,
          summary: 'Stopped from board',
        },
      ])
      h2.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      })
      await turn
    } finally {
      h2.connection.close()
    }
  })

  it('rejects stopTask on closed connections and sessions before and after await', async () => {
    const startedAt = Date.now()
    const closedBefore = fakeControl([
      { pid: 100, ppid: 1, pgid: 100, startedAt: startedAt - 500, command: 'dsh --profile sdk' },
      { pid: 200, ppid: 100, pgid: 200, startedAt: startedAt + 5, command: 'sleep 99' },
    ])
    const h1 = setup({ pid: 100, control: closedBefore.control })
    const opened1 = await h1.connection.newSession('/repo')
    const root1 = h1.makeTarget()
    h1.connection.register(opened1.sessionId, root1.target)
    const turn1 = h1.connection.prompt(opened1.sessionId, [{ type: 'text', text: 'run' }])
    await vi.waitFor(() =>
      expect(h1.received.some((m) => m.method === 'session/prompt')).toBe(true),
    )
    await startBgShell(h1, opened1.sessionId, 'c1', 'j-closed', 'sleep 99', startedAt)
    await vi.waitFor(() => expect(root1.taskUpdates).toHaveLength(1))
    h1.connection.close()
    await expect(turn1).rejects.toMatchObject({ kind: 'closed' })
    await expect(h1.connection.stopTask(opened1.sessionId, 'j-closed')).rejects.toMatchObject({
      kind: 'closed',
    })
    expect(closedBefore.getListCalls()).toBe(0)
    expect(closedBefore.signals).toHaveLength(0)
    expect(root1.taskUpdates).toHaveLength(1)

    let h2Ref: ReturnType<typeof setup> | null = null
    const closeDuringConn = fakeControl(
      [
        { pid: 100, ppid: 1, pgid: 100, startedAt: startedAt - 500, command: 'dsh --profile sdk' },
        { pid: 201, ppid: 100, pgid: 201, startedAt: startedAt + 5, command: 'sleep 99' },
      ],
      {
        ignoreSigterm: true,
        onDelay: () => {
          h2Ref?.connection.close()
        },
      },
    )
    const h2 = setup({ pid: 100, control: closeDuringConn.control })
    h2Ref = h2
    try {
      const opened2 = await h2.connection.newSession('/repo')
      const root2 = h2.makeTarget()
      h2.connection.register(opened2.sessionId, root2.target)
      const turn2 = h2.connection.prompt(opened2.sessionId, [{ type: 'text', text: 'run' }])
      const turn2Done = turn2.catch((error: unknown) => error)
      await vi.waitFor(() =>
        expect(h2.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      await startBgShell(h2, opened2.sessionId, 'c2', 'j-mid-close', 'sleep 99', startedAt)
      await vi.waitFor(() => expect(root2.taskUpdates).toHaveLength(1))
      await expect(h2.connection.stopTask(opened2.sessionId, 'j-mid-close')).rejects.toMatchObject({
        kind: 'closed',
      })
      expect(await turn2Done).toMatchObject({ kind: 'closed' })
      expect(root2.taskUpdates).toHaveLength(1)
    } finally {
      h2.connection.close()
    }

    let h3Ref: ReturnType<typeof setup> | null = null
    let sid3 = ''
    const closeDuringSession = fakeControl(
      [
        { pid: 100, ppid: 1, pgid: 100, startedAt: startedAt - 500, command: 'dsh --profile sdk' },
        { pid: 202, ppid: 100, pgid: 202, startedAt: startedAt + 5, command: 'sleep 99' },
      ],
      {
        ignoreSigterm: true,
        onDelay: () => {
          void h3Ref?.connection.closeSession(sid3)
        },
      },
    )
    const h3 = setup({ pid: 100, control: closeDuringSession.control })
    h3Ref = h3
    try {
      const opened3 = await h3.connection.newSession('/repo')
      sid3 = opened3.sessionId
      const root3 = h3.makeTarget()
      h3.connection.register(sid3, root3.target)
      const turn3 = h3.connection.prompt(sid3, [{ type: 'text', text: 'run' }])
      const turn3Done = turn3.catch(() => null)
      await vi.waitFor(() =>
        expect(h3.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      await startBgShell(h3, sid3, 'c3', 'j-mid-sess', 'sleep 99', startedAt)
      await vi.waitFor(() => expect(root3.taskUpdates).toHaveLength(1))
      await expect(h3.connection.stopTask(sid3, 'j-mid-sess')).rejects.toMatchObject({
        kind: 'closed',
      })
      await turn3Done
      expect(root3.taskUpdates).toHaveLength(1)
    } finally {
      h3.connection.close()
    }
  })

  it('stops child-session and promoted jobs, handles missing command, repeat stops, empty errors, and duplicates', async () => {
    const startedAt = Date.now()
    const fc = fakeControl([
      { pid: 100, ppid: 1, pgid: 100, startedAt: startedAt - 500, command: 'dsh --profile sdk' },
      { pid: 200, ppid: 100, pgid: 200, startedAt: startedAt + 5, command: 'sleep 40' },
      { pid: 201, ppid: 100, pgid: 201, startedAt: startedAt + 6, command: 'sleep 50' },
      { pid: 202, ppid: 100, pgid: 202, startedAt: startedAt + 50, command: 'sleep 77' },
    ])
    const h = setup({ pid: 100, control: fc.control })
    try {
      const opened = await h.connection.newSession('/repo')
      const root = h.makeTarget()
      const child = h.makeTarget()
      h.connection.register(opened.sessionId, root.target)
      h.connection.register('sub-stop', child.target)
      const turn = h.connection.prompt(opened.sessionId, [{ type: 'text', text: 'run' }])
      await vi.waitFor(() =>
        expect(h.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      h.notify('subagent.started', {
        parentSessionId: opened.sessionId,
        childSessionId: 'sub-stop',
      })
      await startBgShell(h, 'sub-stop', 'c-child', 'j-child', 'sleep 40', startedAt)

      // Promoted foreground command via moved().
      h.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'tool/call',
          data: {
            callId: 'c-mv',
            name: 'bash',
            arguments: JSON.stringify({ command: 'sleep 50' }),
          },
        },
      })
      h.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'job/registered',
          data: {
            jobId: 'j-mv',
            kind: 'bash',
            label: 'sleep 50',
            startedAt,
            toolCall: { callId: 'c-mv' },
          },
        },
      })
      h.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'tool/result',
          data: {
            message: {
              id: 'm-mv',
              role: 'tool',
              toolCallId: 'c-mv',
              content: [
                {
                  type: 'text',
                  text: '[still running after 30000ms; moved to background job j-mv]',
                },
              ],
            },
          },
        },
      })

      // Shell job with empty args.command and orphan job/registered without tool/call.
      h.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'tool/call',
          data: {
            callId: 'c-empty',
            name: 'bash',
            arguments: JSON.stringify({ command: '', run_in_background: true }),
          },
        },
      })
      h.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'job/registered',
          data: {
            jobId: 'j-empty',
            kind: 'bash',
            label: 'empty label',
            startedAt,
            toolCall: { callId: 'c-empty' },
          },
        },
      })
      h.notify('session.event', {
        sessionId: opened.sessionId,
        event: {
          type: 'job/registered',
          data: { jobId: 'j-orphan', kind: 'bash', label: 'orphan', startedAt },
        },
      })

      // Stale job and later running job sharing the same command (CodeRabbit #1).
      await startBgShell(h, opened.sessionId, 'c-dup1', 'j-dup1', 'sleep 77', startedAt)
      await startBgShell(h, opened.sessionId, 'c-dup2', 'j-dup2', 'sleep 77', startedAt + 50)

      await vi.waitFor(() => {
        expect(child.taskUpdates).toHaveLength(1)
        expect(root.taskUpdates.at(-1)?.length).toBeGreaterThanOrEqual(4)
      })

      // Child session stop + idempotent repeat stop.
      await h.connection.stopTask('sub-stop', 'j-child')
      expect(fc.signals.some((s) => s.target === -200 && s.signal === 'SIGTERM')).toBe(true)
      expect(child.taskUpdates.at(-1)).toMatchObject([
        { id: 'j-child', status: 'stopped', summary: 'Stopped from board' },
      ])
      const sigCount = fc.signals.length
      await h.connection.stopTask('sub-stop', 'j-child')
      expect(fc.signals).toHaveLength(sigCount)

      // Promoted command stop.
      await h.connection.stopTask(opened.sessionId, 'j-mv')
      expect(fc.signals.some((s) => s.target === -201 && s.signal === 'SIGTERM')).toBe(true)

      // Empty command and orphan jobs are rejected without signalling or settling.
      const beforeNoCmd = fc.signals.length
      await expect(h.connection.stopTask(opened.sessionId, 'j-empty')).rejects.toMatchObject({
        kind: 'agent_error',
      })
      await expect(h.connection.stopTask(opened.sessionId, 'j-orphan')).rejects.toMatchObject({
        kind: 'agent_error',
      })
      expect(fc.signals).toHaveLength(beforeNoCmd)
      expect(root.taskUpdates.at(-1)?.find((task) => task.id === 'j-empty')).toMatchObject({
        kind: 'shell',
        status: 'running',
        stopCapability: 'none',
      })

      // Duplicate running command is rejected as ambiguous without signalling PID 202.
      await expect(h.connection.stopTask(opened.sessionId, 'j-dup1')).rejects.toMatchObject({
        kind: 'agent_error',
      })
      expect(fc.signals.some((s) => Math.abs(s.target) === 202)).toBe(false)

      h.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      })
      await turn
    } finally {
      h.connection.close()
    }

    const emptyErr = fakeControl(
      [
        { pid: 100, ppid: 1, pgid: 100, startedAt: startedAt - 500, command: 'dsh --profile sdk' },
        { pid: 210, ppid: 100, pgid: 210, startedAt: startedAt + 5, command: 'sleep 66' },
      ],
      { failKill: true, failError: '' },
    )
    const h2 = setup({ pid: 100, control: emptyErr.control })
    try {
      const opened = await h2.connection.newSession('/repo')
      const root = h2.makeTarget()
      h2.connection.register(opened.sessionId, root.target)
      const turn = h2.connection.prompt(opened.sessionId, [{ type: 'text', text: 'run' }])
      await vi.waitFor(() =>
        expect(h2.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      await startBgShell(h2, opened.sessionId, 'c-e', 'j-e', 'sleep 66', startedAt)
      await vi.waitFor(() => expect(root.taskUpdates).toHaveLength(1))
      await expect(h2.connection.stopTask(opened.sessionId, 'j-e')).rejects.toMatchObject({
        kind: 'agent_error',
        message:
          'Could not find this background process in the agent process tree; it may have already exited',
      })
      h2.notify('session.event', {
        sessionId: opened.sessionId,
        event: { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      })
      await turn
    } finally {
      h2.connection.close()
    }
  })

  it('defers exit settlement for unregistered child targets until after queued events replay', async () => {
    const startedAt = Date.now()
    const h = setup({ pid: 100 })
    try {
      const opened = await h.connection.newSession('/repo')
      const root = h.makeTarget()
      const child = h.makeTarget()
      h.connection.register(opened.sessionId, root.target)
      const turn = h.connection.prompt(opened.sessionId, [{ type: 'text', text: 'run' }])
      await vi.waitFor(() =>
        expect(h.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )
      h.notify('subagent.started', {
        parentSessionId: opened.sessionId,
        childSessionId: 'sub-late',
      })
      await startBgShell(h, 'sub-late', 'c-late', 'j-late', 'sleep 45', startedAt)
      await vi.waitFor(() =>
        expect(h.received.some((m) => m.method === 'session/prompt')).toBe(true),
      )

      h.rawChild.kill()
      await expect(turn).rejects.toBeInstanceOf(AgentRequestError)

      h.connection.register('sub-late', child.target)
      expect(child.taskUpdates.at(-1)).toMatchObject([
        { id: 'j-late', status: 'stopped', summary: 'Process had already exited' },
      ])
    } finally {
      h.connection.close()
    }
  })
})
