import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REMOTE_DESKTOP_ID } from '@shared/remote-desktop'
import { retireFormerPlugin } from './former-plugin'

const OTHER_ID = 'sh.kettu.dynamic-island'
const OTHER = { installed: true, enabled: true, version: '1.0.0' }

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kettu-former-plugin-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

async function leave(entry: object | null): Promise<void> {
  await mkdir(join(dir, REMOTE_DESKTOP_ID, '1.1.2'), { recursive: true })
  const plugins = { [OTHER_ID]: OTHER, ...(entry ? { [REMOTE_DESKTOP_ID]: entry } : {}) }
  await writeFile(join(dir, 'registry.json'), JSON.stringify({ version: 1, plugins }))
}
const registry = async (): Promise<unknown> =>
  JSON.parse(await readFile(join(dir, 'registry.json'), 'utf8'))

describe('what the Remote Desktop plugin left', () => {
  it('goes, and the setting stays as it was for who used it', async () => {
    await leave({ installed: true, enabled: true })
    const turnOff = vi.fn()
    await retireFormerPlugin(dir, turnOff)
    expect(turnOff).not.toHaveBeenCalled()
    expect(existsSync(join(dir, REMOTE_DESKTOP_ID))).toBe(false)
    expect(await registry()).toEqual({ version: 1, plugins: { [OTHER_ID]: OTHER } })
  })

  it.each([
    ['switched off', { installed: true, enabled: false }],
    ['uninstalled', { installed: false, enabled: false }],
  ])('turns the setting off when the plugin was %s', async (_, entry) => {
    await leave(entry)
    const turnOff = vi.fn()
    await retireFormerPlugin(dir, turnOff)
    expect(turnOff).toHaveBeenCalledTimes(1)
    // Only once: what the user chooses afterwards stays.
    await retireFormerPlugin(dir, turnOff)
    expect(turnOff).toHaveBeenCalledTimes(1)
  })

  it('leaves everything alone where the plugin never was', async () => {
    const turnOff = vi.fn()
    await retireFormerPlugin(join(dir, 'none'), turnOff)
    await leave(null)
    await retireFormerPlugin(dir, turnOff)
    expect(turnOff).not.toHaveBeenCalled()
    expect(await registry()).toEqual({ version: 1, plugins: { [OTHER_ID]: OTHER } })
  })
})
