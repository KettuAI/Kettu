// 托管 SSH 活跃端口转发前端状态隔离、格式化与桌面/配对主机边界测试。

import { beforeEach, describe, expect, it } from 'vitest'
import type { SshPortForward } from '@shared/ssh-vault'
import {
  canOpenForwardInBuiltInBrowser,
  formatForwardMapping,
  formatForwardRemoteTarget,
  forwardsForSession,
} from '@renderer/features/session/ssh-forwards-model'
import { hostSshOf, receiveSshForwards, useSshVaultStore } from './ssh-vault'

function makeForward(partial: Partial<SshPortForward> & { id: string }): SshPortForward {
  const localPort = partial.localPort ?? 54321
  return {
    sessionId: 'sess-a',
    serverId: 'srv-1',
    serverAlias: 'dev-box',
    remoteHost: '127.0.0.1',
    remotePort: 3000,
    localHost: '127.0.0.1',
    localPort,
    previewUrl: `http://127.0.0.1:${localPort}`,
    createdAt: 1000,
    ...partial,
  }
}

describe('SSH port forwards UI store and helpers', () => {
  beforeEach(() => {
    useSshVaultStore.setState({ byHost: {} })
  })

  it('isolates active port forwards by hostId in useSshVaultStore', () => {
    const localFwd = makeForward({ id: 'fwd_local', localPort: 40001 })
    const remoteFwd = makeForward({ id: 'fwd_remote', localPort: 40002, serverAlias: 'prod-eu' })

    receiveSshForwards(null, [localFwd])
    receiveSshForwards('host-paired-1', [remoteFwd])

    const state = useSshVaultStore.getState()
    expect(hostSshOf(state, null).forwards).toEqual([localFwd])
    expect(hostSshOf(state, 'host-paired-1').forwards).toEqual([remoteFwd])
    expect(hostSshOf(state, 'host-other').forwards).toEqual([])
  })

  it('filters and orders forwards belonging to a single session', () => {
    const list = [
      makeForward({ id: 'f2', sessionId: 'sess-a', remotePort: 8080, createdAt: 200 }),
      makeForward({ id: 'f-other', sessionId: 'sess-b', remotePort: 5173, createdAt: 150 }),
      makeForward({ id: 'f1', sessionId: 'sess-a', remotePort: 3000, createdAt: 100 }),
    ]

    expect(forwardsForSession(list, 'sess-a').map((item) => item.id)).toEqual(['f1', 'f2'])
    expect(forwardsForSession(list, 'sess-b').map((item) => item.id)).toEqual(['f-other'])
    expect(forwardsForSession(list, 'sess-empty')).toEqual([])
  })

  it('formats IPv4, IPv6 and localhost loopback mappings concisely', () => {
    const v4 = makeForward({ id: '1', remoteHost: '127.0.0.1', remotePort: 3000, localPort: 51234 })
    const v6 = makeForward({ id: '2', remoteHost: '::1', remotePort: 8000, localPort: 51235 })
    const lh = makeForward({ id: '3', remoteHost: 'localhost', remotePort: 5173, localPort: 51236 })

    expect(formatForwardRemoteTarget(v4)).toBe(':3000')
    expect(formatForwardRemoteTarget(v6)).toBe('[::1]:8000')
    expect(formatForwardRemoteTarget(lh)).toBe('localhost:5173')

    expect(formatForwardMapping(v4)).toBe('dev-box 127.0.0.1:3000 → 127.0.0.1:51234')
    expect(formatForwardMapping(v6)).toBe('dev-box [::1]:8000 → 127.0.0.1:51235')
  })

  it('enables built-in browser preview only on local desktop sessions and guards remote/web hosts', () => {
    expect(canOpenForwardInBuiltInBrowser(null, false)).toBe(true)
    expect(canOpenForwardInBuiltInBrowser('host-daemon-1', false)).toBe(false)
    expect(canOpenForwardInBuiltInBrowser(null, true)).toBe(false)
    expect(canOpenForwardInBuiltInBrowser('host-daemon-1', true)).toBe(false)
  })
})
