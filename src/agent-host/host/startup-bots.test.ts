import { describe, expect, it, vi } from 'vitest'
import type { BoundedStepResult, StartupRunner } from './startup'
import { startBots } from './startup-bots'

describe('startup Bots follow-up', () => {
  it('passes stopping to recall and skips all late-success side effects while stopping', async () => {
    let stopping = false
    const recalled: Array<(() => boolean) | undefined> = []
    const host = {
      bots: {
        load: vi.fn(async () => {}),
        recallBotWorkRequestsForSessions: vi.fn(
          async (_ids: readonly string[], isStopping?: () => boolean) => {
            recalled.push(isStopping)
          },
        ),
        syncChannels: vi.fn(async () => {}),
      },
      sessions: {
        pendingBotWorkFolderQuestionIds: () => ['session-1'],
        recheckFolderQuestions: vi.fn(),
      },
    }
    const housekeeping = { sendFolders: vi.fn() }
    let late!: () => void
    const runner: Pick<StartupRunner, 'run'> = {
      run: vi.fn<StartupRunner['run']>(
        async (
          _step: string,
          work: () => Promise<unknown>,
          options: Parameters<StartupRunner['run']>[2] = {},
        ): Promise<BoundedStepResult<void>> => {
          await work()
          late = options.onLateSuccess as () => void
          return { timedOut: false, value: undefined, settled: Promise.resolve() }
        },
      ),
    }

    await startBots(runner, host, housekeeping, () => stopping)
    expect(recalled).toHaveLength(1)
    expect(recalled[0]?.()).toBe(false)

    stopping = true
    late()
    expect(housekeeping.sendFolders).not.toHaveBeenCalled()
    expect(host.bots.syncChannels).not.toHaveBeenCalled()
  })
})
