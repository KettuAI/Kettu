import { describe, expect, it, vi } from 'vitest'
import {
  activateMemoryStepTarget,
  resolveMemoryStepActivation,
  type MemoryStepBotViewSnapshot,
  type MemoryStepNavigationActions,
} from './memory-step-activation'

function makeActions(view: MemoryStepBotViewSnapshot): {
  actions: MemoryStepNavigationActions
  calls: string[]
  spies: {
    openBot: ReturnType<typeof vi.fn>
    openBotMemoryDoc: ReturnType<typeof vi.fn>
    openBotMemoryColumn: ReturnType<typeof vi.fn>
    openProjectMemory: ReturnType<typeof vi.fn>
  }
} {
  const calls: string[] = []
  const openBot = vi.fn((botId: string) => {
    calls.push(`openBot:${botId}`)
  })
  const openBotMemoryDoc = vi.fn(
    (target: { botId: string; mode: 'edit'; entryId: string; from: 'chat' }) => {
      calls.push(`openBotMemoryDoc:${target.botId}:${target.entryId}:${target.from}`)
    },
  )
  const openBotMemoryColumn = vi.fn((botId: string) => {
    calls.push(`openBotMemoryColumn:${botId}`)
  })
  const openProjectMemory = vi.fn((projectPath: string, memoryId: string) => {
    calls.push(`openProjectMemory:${projectPath}:${memoryId}`)
  })
  return {
    calls,
    spies: { openBot, openBotMemoryDoc, openBotMemoryColumn, openProjectMemory },
    actions: {
      getBotView: () => view,
      openBot,
      openBotMemoryDoc,
      openBotMemoryColumn,
      openProjectMemory,
    },
  }
}

describe('resolveMemoryStepActivation', () => {
  it('opens the exact Bot memory doc when a Bot memory write exists and has a memoryId', () => {
    expect(
      resolveMemoryStepActivation({
        entry: { layer: 'bot', action: 'remember', status: 'written', memoryId: 'mem-1' },
        botId: 'bot-1',
        projectPath: '/tmp/ws',
      }),
    ).toEqual({ kind: 'bot-memory-doc', botId: 'bot-1', entryId: 'mem-1' })

    expect(
      resolveMemoryStepActivation({
        entry: { layer: 'bot', action: 'update', status: 'written', memoryId: 'mem-2' },
        botId: 'kettu-host:0123456789abcdef0123456789abcdef:bot-remote',
        projectPath: null,
      }),
    ).toEqual({
      kind: 'bot-memory-doc',
      botId: 'kettu-host:0123456789abcdef0123456789abcdef:bot-remote',
      entryId: 'mem-2',
    })
  })

  it('falls back to the Bot Memory column when a Bot memory write has no memoryId', () => {
    expect(
      resolveMemoryStepActivation({
        entry: { layer: 'bot', action: 'remember', status: 'written', memoryId: null },
        botId: 'bot-1',
        projectPath: '/tmp/ws',
      }),
    ).toEqual({ kind: 'bot-memory-column', botId: 'bot-1' })

    expect(
      resolveMemoryStepActivation({
        entry: { layer: 'bot', action: 'update', status: 'written', memoryId: '   ' },
        botId: 'bot-1',
        projectPath: '/tmp/ws',
      }),
    ).toEqual({ kind: 'bot-memory-column', botId: 'bot-1' })
  })

  it('returns null for Bot memory steps without a botId, undone remember/update, or standing forget', () => {
    expect(
      resolveMemoryStepActivation({
        entry: { layer: 'bot', action: 'remember', status: 'written', memoryId: 'mem-1' },
        botId: null,
        projectPath: '/tmp/ws',
      }),
    ).toBeNull()

    expect(
      resolveMemoryStepActivation({
        entry: { layer: 'bot', action: 'remember', status: 'undone', memoryId: 'mem-1' },
        botId: 'bot-1',
        projectPath: '/tmp/ws',
      }),
    ).toBeNull()

    expect(
      resolveMemoryStepActivation({
        entry: { layer: 'bot', action: 'update', status: 'undone', memoryId: 'mem-1' },
        botId: 'bot-1',
        projectPath: '/tmp/ws',
      }),
    ).toBeNull()

    expect(
      resolveMemoryStepActivation({
        entry: { layer: 'bot', action: 'forget', status: 'written', memoryId: 'mem-1' },
        botId: 'bot-1',
        projectPath: '/tmp/ws',
      }),
    ).toBeNull()
  })

  it('re-enables activation for an undone forget on Bot memory', () => {
    expect(
      resolveMemoryStepActivation({
        entry: { layer: 'bot', action: 'forget', status: 'undone', memoryId: 'mem-restored' },
        botId: 'bot-1',
        projectPath: null,
      }),
    ).toEqual({ kind: 'bot-memory-doc', botId: 'bot-1', entryId: 'mem-restored' })

    expect(
      resolveMemoryStepActivation({
        entry: { layer: 'bot', action: 'forget', status: 'undone', memoryId: null },
        botId: 'bot-1',
        projectPath: null,
      }),
    ).toEqual({ kind: 'bot-memory-column', botId: 'bot-1' })
  })

  it('ignores non-step proposal statuses', () => {
    for (const status of ['proposed', 'accepted', 'declined'] as const) {
      expect(
        resolveMemoryStepActivation({
          entry: { layer: 'bot', action: 'remember', status, memoryId: 'mem-1' },
          botId: 'bot-1',
          projectPath: '/tmp/ws',
        }),
      ).toBeNull()
    }
  })

  it('preserves project memory navigation and keeps global memory steps non-activating', () => {
    expect(
      resolveMemoryStepActivation({
        entry: { layer: 'project', action: 'update', status: 'written', memoryId: 'proj-1' },
        botId: null,
        projectPath: '/repo/app',
      }),
    ).toEqual({ kind: 'project-memory', projectPath: '/repo/app', memoryId: 'proj-1' })

    expect(
      resolveMemoryStepActivation({
        entry: { layer: 'project', action: 'forget', status: 'undone', memoryId: 'proj-2' },
        botId: null,
        projectPath: '/repo/app',
      }),
    ).toEqual({ kind: 'project-memory', projectPath: '/repo/app', memoryId: 'proj-2' })

    expect(
      resolveMemoryStepActivation({
        entry: { layer: 'project', action: 'remember', status: 'written', memoryId: null },
        botId: null,
        projectPath: '/repo/app',
      }),
    ).toBeNull()

    expect(
      resolveMemoryStepActivation({
        entry: { layer: 'project', action: 'remember', status: 'written', memoryId: 'proj-1' },
        botId: null,
        projectPath: null,
      }),
    ).toBeNull()

    expect(
      resolveMemoryStepActivation({
        entry: { layer: 'global', action: 'remember', status: 'written', memoryId: 'glob-1' },
        botId: 'bot-1',
        projectPath: '/repo/app',
      }),
    ).toBeNull()
  })
})

describe('activateMemoryStepTarget', () => {
  it('opens the exact Bot memory doc directly when already inside that Bot chat', () => {
    const { actions, calls, spies } = makeActions({
      mainKind: 'bot',
      mainBotId: 'bot-1',
      settingsOpen: false,
      botManageOpen: false,
    })

    activateMemoryStepTarget({ kind: 'bot-memory-doc', botId: 'bot-1', entryId: 'mem-1' }, actions)

    expect(spies.openBot).not.toHaveBeenCalled()
    expect(spies.openBotMemoryColumn).not.toHaveBeenCalled()
    expect(spies.openProjectMemory).not.toHaveBeenCalled()
    expect(spies.openBotMemoryDoc).toHaveBeenCalledWith({
      botId: 'bot-1',
      mode: 'edit',
      entryId: 'mem-1',
      from: 'chat',
    })
    expect(calls).toEqual(['openBotMemoryDoc:bot-1:mem-1:chat'])
  })

  it('switches to the Bot first and then opens the Bot memory doc from external bot_work or other views', () => {
    const outsideViews: MemoryStepBotViewSnapshot[] = [
      { mainKind: 'session', mainBotId: null, settingsOpen: false, botManageOpen: false },
      { mainKind: 'bot', mainBotId: 'bot-other', settingsOpen: false, botManageOpen: false },
      { mainKind: 'bot', mainBotId: 'bot-1', settingsOpen: true, botManageOpen: false },
      { mainKind: 'bot', mainBotId: 'bot-1', settingsOpen: false, botManageOpen: true },
    ]

    for (const view of outsideViews) {
      const { actions, calls } = makeActions(view)
      activateMemoryStepTarget(
        { kind: 'bot-memory-doc', botId: 'bot-1', entryId: 'mem-42' },
        actions,
      )
      expect(calls).toEqual(['openBot:bot-1', 'openBotMemoryDoc:bot-1:mem-42:chat'])
    }
  })

  it('opens the Bot Memory column directly inside that Bot chat when memoryId is null', () => {
    const { actions, calls, spies } = makeActions({
      mainKind: 'bot',
      mainBotId: 'bot-1',
      settingsOpen: false,
      botManageOpen: false,
    })

    activateMemoryStepTarget({ kind: 'bot-memory-column', botId: 'bot-1' }, actions)

    expect(spies.openBot).not.toHaveBeenCalled()
    expect(spies.openBotMemoryDoc).not.toHaveBeenCalled()
    expect(calls).toEqual(['openBotMemoryColumn:bot-1'])
  })

  it('switches to the Bot first and then opens the Bot Memory column from outside', () => {
    const { actions, calls, spies } = makeActions({
      mainKind: 'session',
      mainBotId: null,
      settingsOpen: false,
      botManageOpen: false,
    })

    activateMemoryStepTarget({ kind: 'bot-memory-column', botId: 'bot-1' }, actions)

    expect(spies.openBotMemoryDoc).not.toHaveBeenCalled()
    expect(calls).toEqual(['openBot:bot-1', 'openBotMemoryColumn:bot-1'])
  })

  it('routes project memory targets directly to openProjectMemory', () => {
    const { actions, calls, spies } = makeActions({
      mainKind: 'session',
      mainBotId: null,
      settingsOpen: false,
      botManageOpen: false,
    })

    activateMemoryStepTarget(
      { kind: 'project-memory', projectPath: '/repo/app', memoryId: 'proj-9' },
      actions,
    )

    expect(spies.openBot).not.toHaveBeenCalled()
    expect(spies.openBotMemoryDoc).not.toHaveBeenCalled()
    expect(spies.openBotMemoryColumn).not.toHaveBeenCalled()
    expect(calls).toEqual(['openProjectMemory:/repo/app:proj-9'])
  })
})
