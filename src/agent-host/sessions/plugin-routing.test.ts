import { describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { SelectedLimitBackupAccount } from '@shared/limit-account-fallback'
import type { PluginRoute } from '../plugin-runtime/hooks'
import { PluginRouting, type PluginRoutingHost } from './plugin-routing'

const SESSION = { id: 's1' } as SessionSummary
const CURRENT = { agentId: 'codex' as const, model: 'gpt' }
const WORK = { agentId: 'codex~work', modelValue: 'gpt' } as unknown as SelectedLimitBackupAccount

function setup() {
  const route = vi.fn<(...args: unknown[]) => Promise<PluginRoute | null>>(async () => ({
    pluginId: 'p1',
    plugin: 'Router',
    use: 'codex~work',
    reason: 'More room',
  }))
  const routing = new PluginRouting({
    deps: {
      plugins: { wants: () => true, route },
      agents: { has: () => true, status: () => ({ name: 'Codex', limits: [] }) },
    },
    running: () => 2,
  } as unknown as PluginRoutingHost)
  return { routing, route }
}

describe('PluginRouting', () => {
  it('asks once for a turn, of the accounts it was given alone', async () => {
    const { routing, route } = setup()
    expect(routing.due('s1')).toBe(true)
    const chosen = routing.choose(SESSION, CURRENT, [WORK])
    expect(routing.waiting('s1')).toBe(true)
    expect((await chosen)?.backup).toBe(WORK)
    expect(route).toHaveBeenCalledWith(SESSION, {
      current: expect.objectContaining({ agent: 'codex', model: 'gpt', running: 2 }),
      candidates: [expect.objectContaining({ agent: 'codex~work', model: 'gpt' })],
    })
    expect([routing.waiting('s1'), routing.due('s1')]).toEqual([false, false])
    routing.turnStarted('s1')
    expect(routing.due('s1')).toBe(true)
  })

  it('lets what the user picked for the turn win', () => {
    const { routing } = setup()
    routing.userPicked('s1')
    expect(routing.due('s1')).toBe(false)
    routing.turnStarted('s1')
    expect(routing.due('s1')).toBe(true)
  })

  it('stays where it is without an account to go to, or for one that was not offered', async () => {
    const { routing, route } = setup()
    expect(await routing.choose(SESSION, CURRENT, [])).toBeNull()
    expect(route).not.toHaveBeenCalled()
    route.mockResolvedValue({ pluginId: 'p1', plugin: 'Router', use: 'codex~x', reason: 'Why' })
    expect(await routing.choose(SESSION, CURRENT, [WORK])).toBeNull()
  })
})
