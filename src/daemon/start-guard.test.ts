import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { guardStart, type StartGuardProcess } from './start-guard'

class FakeProcess extends EventEmitter {
  exitCode: number | undefined = undefined
  printed = ''
  stderr = { write: (text: string) => (this.printed += text) }
}

const guard = (target: FakeProcess): (() => void) =>
  guardStart(target as unknown as StartGuardProcess)

describe('guardStart', () => {
  it('turns an exit before the daemon started into a failure that says so', () => {
    const target = new FakeProcess()
    guard(target)
    target.emit('exit', 0)
    expect(target.exitCode).toBe(1)
    expect(target.printed).toBe('kettu: The daemon stopped before it had started\n')
  })

  it('leaves a failure and an exit after the start alone', () => {
    const failed = new FakeProcess()
    guard(failed)
    failed.emit('exit', 1)
    const started = new FakeProcess()
    guard(started)()
    started.emit('exit', 0)
    for (const target of [failed, started]) {
      expect(target.exitCode).toBeUndefined()
      expect(target.printed).toBe('')
    }
  })
})
