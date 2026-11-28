// What Kettu sends DeepSeek Harness: answers to its questions and plans, the MCP servers it mounts
// and the errors a turn ends with.

import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { DEEPSEEK } from '../agents/deepseek'
import { AgentRequestError, type PermissionRequest, type SessionTarget } from '../connection'
import {
  DshConnection,
  mcpPatch,
  planAnswer,
  promptContent,
  questionResult,
  serverName,
  turnError,
} from './connection'
import type { QuestionRequest } from './protocol'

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
      promptContent([
        { type: 'text', text: 'look' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        { type: 'resource_link', uri: 'file:///work/app/a%20b.ts', name: 'a b.ts' },
      ]),
    ).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'text', text: '@/work/app/a b.ts' },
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
    await new Promise((resolve) => setTimeout(resolve, 20))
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
})
