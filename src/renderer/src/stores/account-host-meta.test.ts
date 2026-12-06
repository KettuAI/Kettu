import { describe, expect, it } from 'vitest'
import { resolveAccountHostMeta } from '@renderer/features/account/model'
import { THIS_COMPUTER } from './view'

const BASE_ARGS = {
  plain: false,
  isHosted: false,
  cloudOff: false,
  filter: THIS_COMPUTER as string | null,
  otherHostCount: 0,
  selfName: 'friendMac',
  localPlatform: 'darwin',
  allHostsLabel: 'All hosts',
  selfHostedLabel: 'Self-hosted',
  onlineLabel: 'Online',
  remoteHost: null,
  remoteDetail: '',
}

describe('resolveAccountHostMeta', () => {
  it('单机无远端主机时展示本机名与系统平台且不显示多余在线圆点', () => {
    expect(resolveAccountHostMeta(BASE_ARGS)).toEqual({
      kind: 'host',
      label: 'friendMac',
      title: 'friendMac',
      platform: 'darwin',
      dotState: null,
    })
  })

  it('配置多机且选中本机时展示本机名、系统平台与绿色在线圆点', () => {
    expect(
      resolveAccountHostMeta({
        ...BASE_ARGS,
        otherHostCount: 2,
      }),
    ).toEqual({
      kind: 'host',
      label: 'friendMac',
      title: 'friendMac · Online',
      platform: 'darwin',
      dotState: 'online',
    })
  })

  it('选中全部主机时展示 All hosts 聚合态而非单机图标与圆点', () => {
    expect(
      resolveAccountHostMeta({
        ...BASE_ARGS,
        filter: null,
        otherHostCount: 2,
      }),
    ).toEqual({
      kind: 'all',
      label: 'All hosts',
      title: 'All hosts',
    })
  })

  it('单选远端主机时仅显示纯机器名与对应状态圆点，路由和离线时长收进悬停提示', () => {
    expect(
      resolveAccountHostMeta({
        ...BASE_ARGS,
        filter: 'h-linux',
        otherHostCount: 2,
        remoteHost: {
          name: 'dev-box',
          platform: 'linux',
          connection: { state: 'online', address: { host: '192.168.1.9', port: 4000 } },
        },
        remoteDetail: 'LAN',
      }),
    ).toEqual({
      kind: 'host',
      label: 'dev-box',
      title: 'dev-box · LAN',
      platform: 'linux',
      dotState: 'online',
    })

    expect(
      resolveAccountHostMeta({
        ...BASE_ARGS,
        filter: 'h-win',
        otherHostCount: 2,
        remoteHost: {
          name: 'win-studio',
          platform: 'win32',
          connection: { state: 'offline' },
        },
        remoteDetail: 'Offline · 2h ago',
      }),
    ).toEqual({
      kind: 'host',
      label: 'win-studio',
      title: 'win-studio · Offline · 2h ago',
      platform: 'win32',
      dotState: 'offline',
    })

    expect(
      resolveAccountHostMeta({
        ...BASE_ARGS,
        filter: 'h-conn',
        otherHostCount: 2,
        remoteHost: {
          name: 'lab-node',
          platform: 'linux',
          connection: { state: 'connecting' },
        },
        remoteDetail: 'Connecting',
      }),
    ).toEqual({
      kind: 'host',
      label: 'lab-node',
      title: 'lab-node · Connecting',
      platform: 'linux',
      dotState: 'connecting',
    })

    expect(
      resolveAccountHostMeta({
        ...BASE_ARGS,
        filter: 'h-stop',
        otherHostCount: 2,
        remoteHost: {
          name: 'Mason',
          platform: 'darwin',
          connection: { state: 'stopped', reason: 'other_account' },
        },
        remoteDetail: 'Not signed in',
      }),
    ).toEqual({
      kind: 'host',
      label: 'Mason',
      title: 'Mason · Not signed in',
      platform: 'darwin',
      dotState: 'stopped',
    })
  })

  it('正确处理自托管、直连 Web 与云端托管 Web 模式', () => {
    expect(resolveAccountHostMeta({ ...BASE_ARGS, plain: true })).toEqual({ kind: 'none' })

    expect(
      resolveAccountHostMeta({ ...BASE_ARGS, isHosted: true, localPlatform: 'linux' }),
    ).toEqual({
      kind: 'host',
      label: 'friendMac',
      title: 'friendMac',
      platform: 'linux',
      dotState: null,
    })

    expect(resolveAccountHostMeta({ ...BASE_ARGS, cloudOff: true })).toEqual({
      kind: 'text',
      label: 'Self-hosted',
      title: 'Self-hosted',
    })

    // 自托管下如果手动切到局域网/SSH 远端机，仍展示该远端主机与状态点。
    expect(
      resolveAccountHostMeta({
        ...BASE_ARGS,
        cloudOff: true,
        filter: 'h-lan',
        otherHostCount: 1,
        remoteHost: {
          name: 'lan-box',
          platform: 'linux',
          connection: { state: 'offline' },
        },
        remoteDetail: 'Offline',
      }),
    ).toEqual({
      kind: 'host',
      label: 'lan-box',
      title: 'lan-box · Offline',
      platform: 'linux',
      dotState: 'offline',
    })
  })
})
