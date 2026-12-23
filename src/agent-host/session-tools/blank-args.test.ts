import { describe, expect, it, vi } from 'vitest'
import type { SessionDispatcher } from '../session-dispatcher'
import { SessionTools } from '../session-tools'
import {
  afterArg,
  agent,
  baseBranchArg,
  hostArg,
  id,
  mode,
  option,
  projectTargetArg,
  retryOfArg,
  roleRef,
  text,
  title,
  visibilityArg,
} from './args'
import { SESSION_TOOLS } from './schema'
import type { SessionToolsDeps } from './types'

const HERE = {
  hostId: null,
  name: 'Mac',
  platform: 'darwin' as const,
  online: true,
  self: true,
  projects: [{ path: '/repo/api', name: 'api' }],
  agents: [],
  load: null,
}

function botTools() {
  const botDispatch = vi.fn<NonNullable<SessionToolsDeps['botDispatch']>>(async () => ({
    requestId: 'req-1',
    sessionId: 'work-1',
    status: 'pending',
    targetHostName: 'Mac',
    projectName: 'api',
    branch: null,
    error: null,
  }))
  const resolveHost = vi.fn(async () => HERE)
  const main = { id: 'main', title: 'Bot', agentId: 'codex', origin: 'bot_main', botId: 'bot-1' }
  const tools = new SessionTools({
    info: (sessionId: string) => (sessionId === 'main' ? main : null),
    botIdOfSession: () => 'bot-1',
    botDispatch,
    dispatcher: {
      localTarget: async () => HERE,
      resolveHost,
      resolveTarget: resolveHost,
      resolveProject: () => HERE.projects[0]!,
    } as unknown as SessionDispatcher,
  } as unknown as SessionToolsDeps)
  return { tools, botDispatch, resolveHost }
}

describe('blank optional arguments (#10230)', () => {
  it.each(['', '   '])(
    'starts Bot work as if the fields holding %j were left out',
    async (blank) => {
      const { tools, botDispatch, resolveHost } = botTools()
      const caller = { sessionId: 'main', project: '/scratch' }
      const asked = { project: 'api', prompt: 'Fix the build' }

      const plain = await tools.call(caller, 'start_session', asked)
      expect(plain.isError).toBeUndefined()
      const filled = await tools.call(caller, 'start_session', {
        ...asked,
        host: blank,
        title: blank,
        agent: blank,
        model: blank,
        effort: blank,
        service_tier: blank,
        mode: blank,
        role: blank,
        baseBranch: blank,
        retry_of: blank,
        after: blank,
      })
      expect(filled.isError).toBeUndefined()
      expect(botDispatch).toHaveBeenCalledTimes(2)
      expect(botDispatch.mock.calls[1]).toEqual(botDispatch.mock.calls[0])
      // A blank host is this computer: no other one is even looked up.
      expect(resolveHost).not.toHaveBeenCalled()
    },
  )

  it('reads blank text as left out, and keeps null apart for project', () => {
    for (const blank of ['', ' \n ']) {
      expect(id({ id: blank })).toBeUndefined()
      expect(hostArg({ host: blank })).toBeUndefined()
      expect(agent({ agent: blank })).toBeUndefined()
      expect(option({ model: blank }, 'model')).toBeUndefined()
      expect(mode({ mode: blank })).toBeUndefined()
      expect(roleRef({ role: blank })).toBeUndefined()
      expect(baseBranchArg({ baseBranch: blank })).toBeUndefined()
      expect(retryOfArg({ retry_of: blank })).toBeUndefined()
      expect(afterArg({ after: blank })).toBeUndefined()
      expect(visibilityArg({ visibility: blank })).toBeUndefined()
      expect(projectTargetArg({ project: blank })).toBeUndefined()
    }
    expect(projectTargetArg({ project: null })).toBeNull()
  })

  it('still refuses blank required text and values of another type', () => {
    expect(() => id({ id: '' }, true)).toThrow('id must be')
    expect(() => title({ title: ' ' })).toThrow('title')
    expect(() => text({ prompt: '' }, 'prompt')).toThrow('prompt')
    expect(() => visibilityArg({ visibility: '' }, true)).toThrow('visibility')
    expect(() => mode({ mode: 0 })).toThrow('mode')
    expect(() => retryOfArg({ retry_of: false })).toThrow('retry_of')
  })

  it('declares a minimum length on no optional text', () => {
    for (const tool of SESSION_TOOLS) {
      const required = new Set(tool.inputSchema.required ?? [])
      for (const [name, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
        if (required.has(name)) continue
        const min = (schema as { minLength?: number }).minLength ?? 0
        expect(min, `${tool.name}.${name}`).toBe(0)
      }
    }
  })
})
