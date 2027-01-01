import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { describe, expect, it } from 'vitest'
import type { Caller } from '../artifacts/tools'
import { KettuTools, type PluginKettuToolResult, type PluginToolCallOptions } from './kettu-tools'
import { PluginSessionCalls } from './session-calls'

interface Run {
  caller: Caller
  name: string
  input: Record<string, unknown>
}

function setup(canParent?: (pluginId: string, sessionId: string, control: boolean) => boolean) {
  const runs: Run[] = []
  const working = new PluginSessionCalls()
  const names = ['start_session', 'post_inbox']
  const tools = new KettuTools({
    service: {
      toolsForPlugins: () =>
        names.map((name): Tool => ({ name, description: name, inputSchema: { type: 'object' } })),
      callForPlugin: async (caller, name, input): Promise<CallToolResult> => {
        runs.push({ caller, name, input: input as Record<string, unknown> })
        return { content: [{ type: 'text', text: 'done' }] }
      },
      releasePlugin: () => undefined,
    },
    titleOf: () => 'Digest',
    project: async (ref) => ref,
    ...(canParent ? { canParent } : {}),
    worksFor: (pluginId, sessionId) => working.has(pluginId, sessionId),
    session: () => ({ project: '/work/app', folder: '/work/app-tree' }),
    sessionName: () => 'App',
    projectName: () => 'App',
    arguments: {
      files: {
        inFolder: async (_, file) => file,
        file: async (_, __, file) => file,
        whole: async (_, file) => file,
      },
      kept: () => ({ servers: [], skills: [] }),
      routine: async () => null,
      bot: async () => null,
      defaultAgent: () => 'claude-code',
      ceiling: async () => 3,
    },
    starts: {
      reserve: () => ({ commit: () => undefined, release: () => undefined }),
    },
    memoryBackend: () => null,
  })
  const call = (
    permissions: string[],
    name: string,
    input: Record<string, unknown> = {},
    options: PluginToolCallOptions = {},
  ): Promise<PluginKettuToolResult> =>
    tools.call({ pluginId: 'p', permissions }, name, input, options)
  return { runs, working, call }
}

describe('KettuTools.call with asChild', () => {
  it('keeps the plugin as starter for calling, owned and controlled parents', async () => {
    const { call, runs, working } = setup(
      (plugin, id, control) => plugin === 'p' && (id === 'owned' || (control && id === 'sidebar')),
    )
    const start = (session: string, control = false, asChild = true) =>
      call(
        control ? ['sessions.start', 'sessions.control'] : ['sessions.start'],
        'start_session',
        { prompt: 'go' },
        { session, asChild },
      )
    await working.during('p', 'calling', () => start('calling'))
    await start('owned')
    await start('sidebar', true)
    await expect(start('calling')).rejects.toThrow('With asChild')
    await expect(start('sidebar')).rejects.toThrow('With asChild')
    await expect(start('hidden', true)).rejects.toThrow('With asChild')
    await expect(start('owned', true, false)).rejects.toThrow('session may name only')
    expect(runs.map(({ caller }) => caller.external)).toEqual(
      ['calling', 'owned', 'sidebar'].map((parentSessionId) => ({
        parentSessionId,
        starterId: 'plugin:p',
        label: 'Digest',
        transport: 'plugin',
      })),
    )
  })

  it('requires start_session and an authorized parent even without a parent resolver', async () => {
    const { call, runs } = setup()
    const options = { asChild: true, session: 'other' }
    await expect(call(['tools'], 'post_inbox', {}, options)).rejects.toThrow('asChild applies only')
    await expect(call(['sessions.start'], 'start_session', {}, { asChild: true })).rejects.toThrow(
      'requires { session }',
    )
    await expect(
      call(['sessions.start', 'sessions.control'], 'start_session', {}, options),
    ).rejects.toThrow('With asChild')
    expect(runs).toHaveLength(0)
  })
})
