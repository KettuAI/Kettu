import { describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/thread'
import { AGENT_TIMINGS, type AgentSessionHooks } from './deps'
import { ModelLists, programChanged, retryWait } from './model-lists'
import type { Slot } from './slot'

const HOUR = 60 * 60_000
const OLD = 'runtime:2.1.348|bin:/bin/claude:1:10:100'
const NEW = 'runtime:2.1.354|bin:/bin/claude:2:20:200'

function setup(options: {
  id?: AgentId
  kept?: string | null
  readAt?: number
  now?: string | null
  process?: string
}) {
  const kept = {
    program: options.kept === undefined ? OLD : options.kept,
    observedAt: options.readAt ?? Date.now(),
  }
  const found = { program: options.now === undefined ? OLD : options.now }
  const slot = {
    id: options.id ?? 'codex',
    def: { id: options.id ?? 'codex' },
    h: { detection: {} },
    runtime: options.process ? {} : null,
    runtimeProgram: options.process ?? null,
    modelListHeldUntil: 0,
    modelListHeldFor: null,
    optionsFailures: 0,
  } as unknown as Slot
  const lists = new ModelLists({
    timings: AGENT_TIMINGS,
    hooks: () =>
      ({
        optionsKnown: () => true,
        optionsMeta: () => ({ ...kept, configFingerprint: null }),
        optionsProgramSeen: (_id: AgentId, program: string) => {
          kept.program = program
        },
      }) as unknown as AgentSessionHooks,
    programOf: () => Promise.resolve(found.program),
  })
  return { slot, lists, kept, found }
}

describe('programChanged', () => {
  it('goes only by what both marks know', () => {
    expect(programChanged(OLD, NEW)).toBe(true)
    expect(programChanged(OLD, OLD)).toBe(false)
    expect(programChanged(null, NEW)).toBe(false)
    expect(programChanged('runtime:|bin:/bin/claude:1:10:100', OLD)).toBe(false)
    expect(programChanged('runtime:2.1.348|', NEW)).toBe(true)
    // A file that could not be read is no other file.
    expect(programChanged(OLD, 'runtime:2.1.348|cmd:/bin/claude')).toBe(false)
  })
})

describe('retryWait', () => {
  it('doubles from minutes up to the age a list expires at', () => {
    const waits = [1, 2, 3, 7, 8, 100].map((failures) => retryWait(AGENT_TIMINGS, failures))
    expect(waits.map((ms) => ms / 60_000)).toEqual([5, 10, 20, 320, 360, 360])
  })
})

describe('ModelLists', () => {
  it('keeps a list that is recent and of the same program', async () => {
    const { slot, lists } = setup({})
    expect((await lists.check(slot)).stale).toBe(false)
  })

  it('reads again once the program changed, and not again after that', async () => {
    const { slot, lists, kept } = setup({ now: NEW })
    const check = await lists.check(slot)
    expect(check.stale).toBe(true)
    lists.observed(slot, check)
    expect(kept.program).toBe(NEW)
    expect((await lists.check(slot)).stale).toBe(false)
  })

  it('reads again after six hours, and a list no program was noted for', async () => {
    const old = setup({ readAt: Date.now() - 6 * HOUR })
    expect((await old.lists.check(old.slot)).stale).toBe(true)
    const unnoted = setup({ kept: null })
    expect((await unnoted.lists.check(unnoted.slot)).stale).toBe(true)
  })

  it('waits after a read that failed, unless the program changes meanwhile', async () => {
    const { slot, lists, found } = setup({ readAt: Date.now() - 6 * HOUR })
    lists.unread(slot, await lists.check(slot))
    expect((await lists.check(slot)).stale).toBe(false)
    found.program = NEW
    slot.h.detection = {} as Slot['h']['detection']
    expect((await lists.check(slot)).stale).toBe(true)
  })

  it('stays stale while an older process answers', async () => {
    const { slot, lists, kept } = setup({ now: NEW, process: OLD })
    const check = await lists.check(slot)
    expect(check).toMatchObject({ stale: true, oldProcess: true })
    lists.observed(slot, check)
    expect(kept.program).toBe(OLD)
    expect((await lists.check(slot)).stale).toBe(true)
  })

  it('notes the program of the process when the first read installed the agent', async () => {
    const { slot, lists, kept } = setup({ kept: null, now: null, process: NEW })
    lists.observed(slot, await lists.check(slot))
    expect(kept.program).toBe(NEW)
  })

  it('never calls a process of Claude Code old, which starts its program for every session', async () => {
    const { slot, lists } = setup({ id: 'claude-code', now: NEW, process: OLD })
    expect(await lists.check(slot)).toMatchObject({ stale: true, oldProcess: false })
  })

  it('drops the version of a program that was replaced after it was asked', async () => {
    const { slot, lists, found } = setup({})
    await lists.check(slot)
    found.program = 'runtime:2.1.348|bin:/bin/claude:2:20:200'
    expect(await lists.program(slot)).toBe('runtime:|bin:/bin/claude:2:20:200')
  })
})
