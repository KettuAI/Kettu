import { describe, expect, it, vi } from 'vitest'
import type { AgentId } from '@shared/thread'
import type { Live } from './live'
import { BotLevels, type BotLevelsHost } from './bot-levels'

function makeLive(params: {
  agentId: AgentId
  modeValue: string
  choices?: string[]
  carryMode?: string
}): Live {
  const choices = (params.choices ?? [params.modeValue]).map((value) => ({ value, name: value }))
  return {
    id: 'work-1',
    saved: true,
    routineScope: { level: 'read', web: true },
    routineMode: 'plan',
    startedMode: { starter: 1, wanted: 'plan', scope: 'same-scope' },
    outsideTurn: null,
    sessionAlwaysAllow: false,
    record: {
      id: 'work-1',
      origin: 'bot_work',
      agentId: params.agentId,
      permissionPolicy: { source: 'explicit', level: 'ask' },
      botWorkPermission: { level: 'read' },
      ...(params.carryMode !== undefined
        ? { carry: { entryId: 'e-1', fromTurn: 1, values: { mode: params.carryMode } } }
        : {}),
    },
    thread: {
      session: {
        config: [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            value: params.modeValue,
            choices,
          },
        ],
      },
    },
  } as unknown as Live
}

function makeHost(live: Live): {
  host: BotLevelsHost
  save: ReturnType<typeof vi.fn>
  touch: ReturnType<typeof vi.fn>
} {
  const save = vi.fn()
  const touch = vi.fn()
  const host: BotLevelsHost = {
    deps: {} as BotLevelsHost['deps'],
    live: new Map([[live.id, live]]),
    recordOf: () => live.record,
    revive: async () => live,
    botChatLevelPlan: () => ({ scope: { level: 'commands', web: true }, mode: null }),
    workflowPermissionOfBotLevel: (level) =>
      level === 'full' ? 'full-access' : level === 'commands' ? 'auto' : 'ask',
    setBotChatLevel: async () => {},
    setConfigOptionInternal: async () => {},
    save,
    persist: () => {},
    touch,
    pauseQueue: () => {},
    drainQueue: () => {},
    drainInterSessionSync: () => false,
  }
  return { host, save, touch }
}

describe('BotLevels.lowerWork full elevation scope clearing', () => {
  it('clears retained read scope for unranked non-safe modes (OpenCode build, Cline act, and carried mode)', async () => {
    for (const [agentId, modeValue, carryMode] of [
      ['opencode', 'build', undefined],
      ['cline', 'act', undefined],
      ['opencode', 'plan', 'build'],
    ] as const) {
      const live = makeLive({
        agentId,
        modeValue,
        choices: ['plan', 'build', 'act'],
        carryMode,
      })
      const { host, save, touch } = makeHost(live)
      const levels = new BotLevels(host)

      expect(await levels.lowerWork('work-1', 'full')).toBe(true)
      expect(live.routineScope).toBeNull()
      expect(live.routineMode).toBeNull()
      expect(live.startedMode).toBeNull()
      expect(live.record.permissionPolicy).toEqual({ source: 'explicit', level: 'full-access' })
      expect(live.record.botWorkPermission).toEqual({ level: 'full' })
      expect(save).toHaveBeenCalledTimes(1)
      expect(touch).toHaveBeenCalledWith('work-1')
    }
  })

  it('preserves retained read scope for unranked safe modes and ranked modes below full', async () => {
    for (const [agentId, modeValue] of [
      ['opencode', 'plan'],
      ['gemini', 'default'],
      ['gemini', 'ask'],
      ['claude-code', 'acceptEdits'],
      ['claude-code', 'auto'],
      ['claude-code', 'plan'],
    ] as const) {
      const live = makeLive({
        agentId,
        modeValue,
        choices: [modeValue, 'plan'],
      })
      const { host } = makeHost(live)
      const levels = new BotLevels(host)

      expect(await levels.lowerWork('work-1', 'full')).toBe(true)
      expect(live.routineScope).toEqual({ level: 'read', web: true })
    }
  })

  it('clears retained read scope for ranked full-access modes', async () => {
    for (const [agentId, modeValue] of [
      ['claude-code', 'bypassPermissions'],
      ['codex', 'agent-full-access'],
    ] as const) {
      const live = makeLive({
        agentId,
        modeValue,
        choices: ['default', modeValue],
      })
      const { host } = makeHost(live)
      const levels = new BotLevels(host)

      expect(await levels.lowerWork('work-1', 'full')).toBe(true)
      expect(live.routineScope).toBeNull()
      expect(live.record.permissionPolicy).toEqual({ source: 'explicit', level: 'full-access' })
    }
  })
})
