import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotHostTarget } from '@shared/bots'

vi.mock('@renderer/lib/platform', () => ({
  isMac: true,
  isWindows: false,
  isLinux: false,
  isMod: () => false,
  isWeb: false,
  multiHost: true,
  platform: 'darwin',
  hasCaptionButtons: false,
  TITLE_ROW: 44,
  formatShortcut: (shortcut: string) => shortcut,
}))

import {
  INITIAL_BOT_TARGETS_STATE,
  selectBotTargets,
  selectBotTargetsSnapshot,
} from './bot-targets'
import { useBotsStore } from './bots'
import { useHostsStore } from './hosts'

const HOST_B = 'b'.repeat(32)

function target(hostId: string | null, name: string, projectName: string): BotHostTarget {
  return {
    hostId,
    name,
    platform: 'darwin',
    online: true,
    self: hostId === null,
    projects: [{ path: `/work/${projectName}`, name: projectName }],
    agents: [],
    load: null,
  }
}

const LOCAL_TARGETS = [target(null, 'Host A', 'alpha'), target(HOST_B, 'Host B', 'beta')]
const REMOTE_TARGETS = [target(null, 'Host B', 'beta'), target('host-a', 'Host A', 'alpha')]

describe('Bot targets isolation across hosts', () => {
  let localImpl: () => Promise<{ targets: BotHostTarget[] }>
  let remoteImpl: () => Promise<{ targets: BotHostTarget[] }>

  beforeEach(() => {
    localImpl = () => Promise.resolve({ targets: LOCAL_TARGETS })
    remoteImpl = () => Promise.resolve({ targets: REMOTE_TARGETS })
    vi.stubGlobal('window', {
      kettu: {
        agents: {
          request: (method: string) =>
            method === 'bots.listTargets' ? localImpl() : Promise.resolve(undefined),
        },
        hosts: {
          request: (hostId: string, method: string) =>
            hostId === HOST_B && method === 'bots.listTargets'
              ? remoteImpl()
              : Promise.reject(new Error('Unknown host')),
        },
      },
    })
    useHostsStore.setState({
      status: {
        self: { name: 'Host A', platform: 'darwin', version: '0.1.108', model: 'Mac' },
        hosts: [
          {
            id: HOST_B,
            publicKey: 'pk-b',
            name: 'Host B',
            platform: 'darwin',
            version: '0.1.108',
            addresses: [],
            deviceName: 'Host B',
            addedAt: 1,
            lastOnlineAt: 1,
            removed: false,
            connection: { state: 'online', peer: true },
          },
        ],
        plainTextKey: false,
        keyFailed: false,
      },
    })
    useBotsStore.setState({
      targets: [],
      targetsHome: null,
      targetsState: INITIAL_BOT_TARGETS_STATE,
    })
  })

  it('returns empty and clears stale targets when switching to another host whose fetch fails', async () => {
    const first = await useBotsStore.getState().refreshTargets(null)
    expect(first.map((h) => h.projects[0]?.name)).toEqual(['alpha', 'beta'])

    remoteImpl = () => Promise.reject(new Error('Host B unreachable'))
    const second = await useBotsStore.getState().refreshTargets(HOST_B)
    expect(second).toEqual([])
    expect(useBotsStore.getState().targets).toEqual([])
    expect(useBotsStore.getState().targetsHome).toBe(HOST_B)
  })

  it('preserves cached targets on failure only when retrying the same host', async () => {
    await useBotsStore.getState().refreshTargets(null)
    localImpl = () => Promise.reject(new Error('Temporary timeout'))
    const retry = await useBotsStore.getState().refreshTargets(null, { force: true })
    expect(retry.map((h) => h.projects[0]?.name)).toEqual(['alpha', 'beta'])
    expect(useBotsStore.getState().targetsHome).toBeNull()
  })

  it('never leaks targets from a newer host when an older host request rejects late', async () => {
    let rejectRemote!: (err: Error) => void
    remoteImpl = () =>
      new Promise((_, reject) => {
        rejectRemote = reject
      })
    const pendingRemote = useBotsStore.getState().refreshTargets(HOST_B)
    const localResult = await useBotsStore.getState().refreshTargets(null)
    expect(localResult.map((h) => h.projects[0]?.name)).toEqual(['alpha', 'beta'])

    rejectRemote(new Error('Remote timed out'))
    expect(await pendingRemote).toEqual([])
    expect(useBotsStore.getState().targetsHome).toBeNull()
    expect(useBotsStore.getState().targets.map((h) => h.projects[0]?.name)).toEqual([
      'alpha',
      'beta',
    ])
  })

  it('reports empty loading state when reading targets for a non-matching home, and exposes error + recovery', async () => {
    await useBotsStore.getState().refreshTargets(null)

    // Before switching, reading for HOST_B must never expose Host A targets.
    expect(selectBotTargets(useBotsStore.getState(), HOST_B)).toEqual([])
    expect(selectBotTargetsSnapshot(useBotsStore.getState(), HOST_B)).toEqual({
      targets: [],
      loading: true,
      error: null,
    })

    remoteImpl = () => Promise.reject(new Error('Host B offline'))
    await useBotsStore.getState().refreshTargets(HOST_B)
    expect(selectBotTargetsSnapshot(useBotsStore.getState(), HOST_B)).toEqual({
      targets: [],
      loading: false,
      error: 'Host B offline',
    })

    remoteImpl = () => Promise.resolve({ targets: REMOTE_TARGETS })
    await useBotsStore.getState().refreshTargets(HOST_B, { force: true })
    const recovered = selectBotTargetsSnapshot(useBotsStore.getState(), HOST_B)
    expect(recovered.loading).toBe(false)
    expect(recovered.error).toBeNull()
    expect(recovered.targets.map((h) => h.projects[0]?.name)).toEqual(['beta', 'alpha'])
  })
})
