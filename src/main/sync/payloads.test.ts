import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { AccountStatus } from '@shared/account'
import { InMemorySyncKeyStore } from './crypto'
import { ConfigSyncService } from './service'
import { FakeVault, SettingsAdapter } from './testing/fakes'

const ACCOUNT = {
  state: 'signed-in',
  account: { id: 'acc-9725', email: 'test@example.com', name: 'Test', avatar: null },
  plan: null,
  subscription: 'none',
} as unknown as AccountStatus

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The conflicts here once both computers changed the same command and the same setting. */
async function conflictsWith(otherName: string) {
  const vault = new FakeVault()
  const device = async (id: string, name: string) => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-payloads-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const adapter = new SettingsAdapter({ general: {} })
    const service = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => id,
      getDeviceName: () => name,
      getAccountStatus: () => ACCOUNT,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'token',
      keyStore: new InMemorySyncKeyStore(),
      adapter,
      createBackend: () => vault,
    })
    cleanups.push(() => service.stop())
    await service.start()
    const write = (text: string) => {
      adapter.commands.set('ship', text)
      adapter.settings = { general: { sessionTitleConstraints: text } }
    }
    return { service, write }
  }
  const other = await device('id-other', otherName)
  other.write('before')
  const { recovery } = await other.service.enableFresh()
  await other.service.syncNow()
  const here = await device('id-here', 'Studio')
  await here.service.restoreWithRecoveryCode(recovery.recoveryCode)
  await here.service.syncNow()
  other.write('theirs')
  await other.service.syncNow()
  here.write('mine')
  const { conflicts } = await here.service.syncNow()
  expect(conflicts.map(({ domain }) => domain).sort()).toEqual(['commands-roles', 'settings'])
  return conflicts.map((one) => [one.localDeviceName, one.remoteDeviceName])
}

it('names both computers of a conflict (#9725)', async () => {
  expect(await conflictsWith('Laptop')).toEqual(Array(2).fill(['Studio', 'Laptop']))
})

it('does not show an id for a computer that has not told its name', async () => {
  expect(await conflictsWith('')).toEqual(Array(2).fill(['Studio', '']))
})
