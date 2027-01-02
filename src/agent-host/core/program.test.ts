import { afterEach, describe, expect, it, vi } from 'vitest'
import { answeringCore } from '../testing/core-script'
import { coreEnv } from '@shared/core-program'
import { CoreProgram, type CoreMessage } from './program'

describe.skipIf(process.platform === 'win32')('CoreProgram', () => {
  it('runs all services in one program, which ends with the last of them', async () => {
    const file = await answeringCore(`
      const { service, op } = message
      say({ service, type: op === 'end' ? 'ended' : op, pid: process.pid })`)
    const program = new CoreProgram(file, vi.fn())
    const heard: (CoreMessage & { pid?: number })[] = []
    const failed = vi.fn()
    const listener = { message: (message: CoreMessage) => heard.push(message), failed }
    const first = program.open('usage', {}, listener)!
    const second = program.open('files', {}, listener)!
    await expect.poll(() => heard.length).toBe(2)
    await first.close()
    second.send({ op: 'after' })
    await expect.poll(() => heard.at(-1)?.type).toBe('after')
    await second.close()
    expect(new Set(heard.map((message) => message.pid)).size).toBe(1)
    const again = program.open('files', {}, listener)!
    await expect.poll(() => heard.length).toBe(4)
    expect(heard.at(-1)!.pid).not.toBe(heard[0]!.pid)
    await again.close()
    expect(failed).not.toHaveBeenCalled()
  })

  it('tells every service of a failure and is not started again', async () => {
    const program = new CoreProgram(
      await answeringCore(`if (message.op === 'crash') process.exit(5)`),
      vi.fn(),
    )
    const failed = vi.fn()
    const listener = { message: () => {}, failed }
    const first = program.open('usage', {}, listener)!
    program.open('files', {}, listener)
    first.send({ op: 'crash' })
    await expect
      .poll(() => failed.mock.calls)
      .toEqual([
        ['it ended with code 5', true],
        ['it ended with code 5', true],
      ])
    expect(program.open('usage', {}, listener)).toBeNull()
    await first.close()
  })
})

describe('the environment of the program', () => {
  afterEach(() => vi.restoreAllMocks())

  it('names the zone times are read in, or gives its offset when it has no name', () => {
    const named = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
    const as = (timeZone: string | undefined): void => {
      named.mockReturnValue({ timeZone } as Intl.ResolvedDateTimeFormatOptions)
    }
    as('America/New_York')
    expect(coreEnv()['TZ']).toBe('America/New_York')
    const behind = vi.spyOn(Date.prototype, 'getTimezoneOffset')
    for (const [name, minutes, offset] of [
      [undefined, -480, '+08:00'],
      ['+08:00', 480, '-08:00'],
      ['Etc/Unknown', 0, '+00:00'],
      [undefined, 210, '-03:30'],
    ] as const) {
      as(name)
      behind.mockReturnValue(minutes)
      expect(coreEnv()['TZ']).toBe(offset)
    }
  })
})
