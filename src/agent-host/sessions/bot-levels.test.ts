import { describe, expect, it } from 'vitest'
import type { PermissionScope } from '@shared/routines'
import type { ConfigOption } from '@shared/thread'
import { BotLevels, type BotLevelsHost } from './bot-levels'
import type { Live } from './live'

const READ: PermissionScope = { level: 'read', web: false }

function setup(config: ConfigOption[] | null, take = true, written = true) {
  const order: string[] = []
  const holds: [string, boolean][] = []
  const connection = {
    holdTurnScope: (id: string, held: boolean) => holds.push([id, held]),
  }
  const live = {
    id: 's-1',
    record: { agentId: 'claude-code', acpSessionId: 'acp-1' } as Live['record'],
    thread: { session: { config: config ?? [] } },
    connection,
    routineScope: null,
    deliveringInterSession: false,
    botTurn: false,
    outsideTurn: null,
    turn: null,
  } as unknown as Live
  const mode = (value: string): ConfigOption[] =>
    (config ?? []).map((item) => (item.id === 'mode' ? { ...item, value } : item))
  const host = {
    deps: {
      file: {
        flushWritten: async () => {
          order.push('flush')
          return written
        },
      },
      diagnostics: { log: () => {} },
      agents: { runtime: () => null },
    },
    live: new Map([[live.id, live]]),
    persist: () => order.push(`persist:${live.record.botTurnRestore?.value ?? '-'}`),
    touch: () => {},
    update: (_: Live, changes: { config?: ConfigOption[] }) => {
      if (changes.config) live.thread.session.config = changes.config
    },
    setConfigOptionInternal: async (_: string, _id: string, value: string) => {
      order.push(`set:${value}`)
      if (take) live.thread.session.config = mode(value)
    },
  } as unknown as BotLevelsHost
  return { live, levels: new BotLevels(host), order, holds, connection }
}

const MODES: ConfigOption[] = [
  {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value: 'bypassPermissions',
    choices: [
      { value: 'default', name: 'Default' },
      { value: 'bypassPermissions', name: 'Bypass' },
    ],
  },
]

describe("a session's mode for a Bot's or Routine's turn (#11742)", () => {
  it('writes out the mode to put back before it changes the mode, and checks it took', async () => {
    const { live, levels, order } = setup(MODES)
    const lowering = levels.lower(live, { optionId: 'mode', mode: 'default' })
    expect(live.lowering).toBe(lowering)
    expect(await lowering).toBe(true)
    expect(order).toEqual(['persist:bypassPermissions', 'flush', 'set:default'])
    expect(live.record.botTurnRestore).toEqual({
      optionId: 'mode',
      value: 'bypassPermissions',
      applied: 'default',
    })
    expect(live.lowering).toBeUndefined()

    // Not written out: the mode stays as it is, with nothing left to put back.
    const unwritten = setup(MODES, true, false)
    expect(
      await unwritten.levels.lower(unwritten.live, { optionId: 'mode', mode: 'default' }),
    ).toBe(false)
    expect(unwritten.order).toEqual(['persist:bypassPermissions', 'flush'])
    expect(unwritten.live.record.botTurnRestore).toBeUndefined()
    expect(unwritten.live.deliveringInterSession).toBe(false)

    const failing = setup(MODES, false)
    expect(await failing.levels.lower(failing.live, { optionId: 'mode', mode: 'default' })).toBe(
      false,
    )
  })

  it('frees the delivery of a session in no mode Kettu can read', async () => {
    const { live, levels, order } = setup(null)
    live.deliveringInterSession = true
    expect(await levels.lower(live, { optionId: 'mode', mode: 'default' })).toBe(false)
    expect(live.deliveringInterSession).toBe(false)
    expect(order).toEqual([])
  })

  it('keeps the mode to put back while the session lists no modes', async () => {
    const { live, levels, order } = setup(null)
    live.record.botTurnRestore = {
      optionId: 'mode',
      value: 'bypassPermissions',
      applied: 'default',
    }
    await levels.restoreMode(live)
    expect(live.record.botTurnRestore).toBeDefined()
    expect(order).toEqual([])

    live.thread.session.config = MODES.map((item) => ({ ...item, value: 'default' }))
    await levels.restoreMode(live)
    expect(order).toEqual(['set:bypassPermissions', 'persist:-'])
    expect(live.record.botTurnRestore).toBeUndefined()
  })

  it('lets the hold go on the connection that took it, and gives back the scope it put aside', () => {
    const { live, levels, holds } = setup(MODES)
    const own: PermissionScope = { level: 'commands', web: true }
    live.routineScope = own
    levels.holdScope(live, READ)
    expect(live.routineScope).toBe(READ)
    live.connection = null
    levels.releaseScope(live)
    expect(holds).toEqual([
      ['acp-1', true],
      ['acp-1', false],
    ])
    expect(live.routineScope).toBe(own)

    // The owner's own change during the turn stands.
    levels.holdScope(live, READ)
    live.routineScope = null
    levels.releaseScope(live)
    expect(live.routineScope).toBeNull()
  })
})
