import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OPENCODE } from '../agents/opencode'
import { stopOpenCodeAccounts } from './opencode'
import { Harness, Slot } from './slot'

const open = vi.hoisted(() => vi.fn())
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  open,
}))

describe('OpenCode executable release on Windows', () => {
  const command = 'C:\\tools\\opencode.exe'

  function release(state: 'running' | 'failed' = 'running', givenUp = false) {
    const h = new Harness(OPENCODE)
    h.task = { kind: 'update', state, command: 'upgrade', method: null, error: null }
    h.detection = {
      state: 'available',
      adapter: null,
      spec: {
        command,
        args: [],
        env: {},
        shell: false,
        display: { command, args: [], env: {} },
      },
    }
    const slot = new Slot('opencode', h, null)
    return stopOpenCodeAccounts([slot], new Map(), 'win32', vi.fn(), () => givenUp)
  }

  beforeEach(() => {
    open.mockReset()
  })

  it('retries a busy executable and closes the probe before proceeding', async () => {
    const close = vi.fn()
    open.mockRejectedValueOnce({ code: 'EBUSY' }).mockResolvedValue({ close })
    await release()
    expect(open).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenCalledWith(command, 'r+')
    expect(close).toHaveBeenCalledOnce()
  })

  it('rejects an update when the executable stays locked', async () => {
    open.mockRejectedValue({ code: 'EBUSY' })
    await expect(release()).rejects.toMatchObject({ code: 'busy' })
    expect(open.mock.calls.length).toBeGreaterThan(1)
  })

  it.each(['EACCES', 'EPERM'])('leaves %s to the installer without retrying', async (code) => {
    open.mockRejectedValue({ code })
    await release()
    expect(open).toHaveBeenCalledOnce()
  })

  it('skips the probe on idle removal after a failed update', async () => {
    await release('failed')
    expect(open).not.toHaveBeenCalled()
  })

  it('skips the probe when a process is known to be running after stop', async () => {
    await release('running', true)
    expect(open).not.toHaveBeenCalled()
  })
})
