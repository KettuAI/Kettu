import { describe, expect, it } from 'vitest'
import type { LinkState } from '@shared/remote/link'
import type { Welcome } from '@shared/remote/protocol'
import { isReportSaveOnly } from './report'
import { reduceWebHost, type WebHost } from './web-host'

function makeWelcome(account?: string): Welcome {
  return {
    type: 'welcome',
    protocol: 1,
    host: { name: 'ubuntu-daemon', platform: 'linux', version: '0.1.59' },
    role: 'owner',
    device: { id: 'dev-1', name: 'Browser' },
    terminal: true,
    addresses: [],
    features: [],
    ...(account !== undefined ? { account } : {}),
  }
}

const baseWebHost: WebHost = {
  id: 'host-1',
  name: 'ubuntu-daemon',
  platform: null,
  version: null,
  address: null,
  connection: { state: 'connecting' },
  lastOnlineAt: null,
  device: { id: null, name: 'Browser' },
}

describe('isReportSaveOnly and webHost account sync (#4621)', () => {
  it('treats unsigned-in web host connections as save-only while allowing signed-in web hosts to submit', () => {
    // Web 端（自建中继等）所连主机未登录云账号时，必须识别为仅本地保存。
    expect(
      isReportSaveOnly({
        hostId: null,
        isWeb: true,
        cloudOff: false,
        localSignedIn: false,
        webHostAccount: null,
      }),
    ).toBe(true)

    // 即使托管 Web 浏览器本身有账号状态，但所连 daemon 未登录云账号时也不可代提交。
    expect(
      isReportSaveOnly({
        hostId: null,
        isWeb: true,
        cloudOff: false,
        localSignedIn: true,
        webHostAccount: null,
      }),
    ).toBe(true)

    // 所连 daemon 已登录云账号时，允许直接提交到 Kettu。
    expect(
      isReportSaveOnly({
        hostId: null,
        isWeb: true,
        cloudOff: false,
        localSignedIn: false,
        webHostAccount: 'acc_daemon_1',
      }),
    ).toBe(false)

    // 首次握手完成前（undefined）回退至本地账号态。
    expect(
      isReportSaveOnly({
        hostId: null,
        isWeb: true,
        cloudOff: false,
        localSignedIn: false,
        webHostAccount: undefined,
      }),
    ).toBe(true)
    expect(
      isReportSaveOnly({
        hostId: null,
        isWeb: true,
        cloudOff: false,
        localSignedIn: true,
        webHostAccount: undefined,
      }),
    ).toBe(false)
  })

  it('keeps desktop local, remote host and cloud-off behavior intact', () => {
    expect(
      isReportSaveOnly({
        hostId: null,
        isWeb: false,
        cloudOff: false,
        localSignedIn: false,
        webHostAccount: undefined,
      }),
    ).toBe(true)
    expect(
      isReportSaveOnly({
        hostId: null,
        isWeb: false,
        cloudOff: false,
        localSignedIn: true,
        webHostAccount: undefined,
      }),
    ).toBe(false)
    expect(
      isReportSaveOnly({
        hostId: 'other-host',
        isWeb: false,
        cloudOff: false,
        localSignedIn: false,
        webHostAccount: undefined,
      }),
    ).toBe(false)
    expect(
      isReportSaveOnly({
        hostId: 'other-host',
        isWeb: false,
        cloudOff: true,
        localSignedIn: true,
        webHostAccount: 'acc_1',
      }),
    ).toBe(true)
  })

  it('records welcome.account on WebHost when connected', () => {
    const signedOut: LinkState = { kind: 'connected', welcome: makeWelcome() }
    expect(reduceWebHost(baseWebHost, signedOut, 1000, 'https://relay.example').account).toBeNull()

    const signedIn: LinkState = { kind: 'connected', welcome: makeWelcome('acc_123') }
    expect(reduceWebHost(baseWebHost, signedIn, 2000, 'https://relay.example').account).toBe(
      'acc_123',
    )
  })
})
