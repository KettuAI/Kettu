import { describe, expect, it, vi } from 'vitest'
import type { Patch, ToolEntry } from '@shared/thread'
import type { PermissionRequest } from '../connection'
import type { SessionRecord } from '../storage'
import type { SessionPlugins } from './deps'
import type { Live } from './live'
import { PluginRequests, type PluginRequestsHost } from './plugin-requests'

const PLUGIN = { pluginId: 'p1', plugin: 'Rules' }

const TOOL = {
  kind: 'tool',
  id: 't:1',
  title: 'Run ls',
  toolKind: 'execute',
  rawInput: 'ls',
  locations: [],
} as unknown as ToolEntry

const REQUEST = {
  toolCallId: '1',
  toolEntryId: 't:1',
  output: { patches: [], effects: [] },
  options: [
    { id: 'yes', name: 'Allow once', kind: 'allow_once' },
    { id: 'always', name: 'Always', kind: 'allow_always' },
    { id: 'no', name: 'Reject', kind: 'reject_once' },
  ],
} as unknown as PermissionRequest

function setup(tool: ToolEntry = TOOL, origin = 'user') {
  const record = { id: 's1', origin, parentId: null } as SessionRecord
  const live = {
    id: 's1',
    record,
    thread: { byId: { [tool.id]: tool }, order: [tool.id] },
  } as unknown as Live
  const patches: Patch[] = []
  const controls = { approves: true }
  const turn = { held: false }
  const plugins = {
    wants: () => true,
    controls: () => controls,
    check: vi.fn(async () => ({ allow: PLUGIN })),
    approved: vi.fn(),
  }
  const requests = new PluginRequests({
    deps: { plugins: plugins as unknown as SessionPlugins },
    live: new Map([['s1', live]]),
    records: new Map([['s1', record]]),
    summary: () => ({ id: 's1' }),
    applyOutput: vi.fn(),
    emit: (_live: Live, added: Patch[]) => void patches.push(...added),
    nextId: () => 'e:1',
    touch: vi.fn(),
    isHeld: () => turn.held,
    ask: vi.fn(),
  } as unknown as PluginRequestsHost)
  const ask = async (request: PermissionRequest) => {
    const refused = await requests.check(live, request, new AbortController().signal)
    return refused ?? requests.approval(live, request)
  }
  return { ask, requests, live, plugins, controls, turn, patches }
}

describe('PluginRequests', () => {
  it('allows once what a plugin approved, and says in the thread that the plugin did', async () => {
    const { ask, patches, plugins } = setup()
    expect(await ask(REQUEST)).toEqual({ optionId: 'yes' })
    expect(patches).toContainEqual({
      op: 'entry.add',
      entry: expect.objectContaining({ kind: 'plugin_approval', ...PLUGIN, request: 'ls' }),
    })
    // Never as the user's own answer.
    expect(JSON.stringify(patches)).not.toContain('permissionResult')
    expect(plugins.approved).toHaveBeenCalledOnce()
    // The answer is for this request alone.
    plugins.check.mockResolvedValue(null as never)
    expect(await ask(REQUEST)).toBeNull()
  })

  it('leaves to the user what is not a plain request to use a tool', async () => {
    const mine: Partial<PermissionRequest>[] = [
      { mustAsk: true },
      { nonBlocking: true },
      { risk: 'destructive' },
      { mcpTool: null },
      { mcpTool: { server: 'kettu', tool: 'install_extension', rawInput: {} } },
      { options: REQUEST.options.filter(({ kind }) => kind !== 'allow_once') },
    ]
    for (const part of mine) {
      const { ask, plugins } = setup()
      expect(await ask({ ...REQUEST, ...part }), JSON.stringify(part)).toBeNull()
      expect(plugins.check).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
        approve: false,
      })
    }
    // A question, a plan and a form of a server ask for no permission, so no plugin hears of them.
    for (const part of [
      { questions: [] },
      { plan: 'Do it' },
      { elicitation: {} },
    ] as unknown as Partial<PermissionRequest>[]) {
      const { ask, plugins } = setup()
      expect(await ask({ ...REQUEST, ...part })).toBeNull()
      expect(plugins.check).not.toHaveBeenCalled()
    }
    const named = setup({ ...TOOL, toolKind: 'other', title: 'kettu: install_extension' })
    expect(await named.ask(REQUEST)).toBeNull()
  })

  it('approves nothing in a turn held to what someone outside may do', async () => {
    const { ask, turn, patches, plugins } = setup()
    turn.held = true
    expect(await ask(REQUEST)).toBeNull()
    expect(plugins.check).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ command: 'ls' }),
      { approve: false },
    )
    expect(patches).toEqual([])
    expect(plugins.approved).not.toHaveBeenCalled()
  })

  it('takes no approval once the switch is off, and none in a session of Kettu’s own', async () => {
    const { requests, live, controls, patches } = setup()
    await requests.check(live, REQUEST, new AbortController().signal)
    controls.approves = false
    expect(requests.approval(live, REQUEST)).toBeNull()
    expect(patches).toEqual([])
    const own = setup(TOOL, 'bot_work')
    expect(await own.ask(REQUEST)).toBeNull()
    expect(own.plugins.check).not.toHaveBeenCalled()
  })
})
