import { describe, expect, it } from 'vitest'
import {
  resolveRemoteHostPill,
  resolveSessionCardAttribution,
  showsHostAcrossHosts,
} from '@renderer/features/sidebar/host-pill-model'

describe('showsHostAcrossHosts', () => {
  it('未配置多机或仅筛选展示单台主机时返回 false，隐藏冗余主机标', () => {
    expect(showsHostAcrossHosts(null)).toBe(false)
    expect(showsHostAcrossHosts(undefined)).toBe(false)
    expect(showsHostAcrossHosts([])).toBe(false)
    expect(showsHostAcrossHosts([null])).toBe(false)
    expect(showsHostAcrossHosts(['host-linux'])).toBe(false)
  })

  it('同时展示两台及以上主机（如所有电脑视图）时返回 true', () => {
    expect(showsHostAcrossHosts([null, 'host-linux'])).toBe(true)
    expect(showsHostAcrossHosts(['host-a', 'host-b'])).toBe(true)
  })
})

describe('resolveRemoteHostPill', () => {
  it('单主机视图或本机项（hostId 为 null）返回 null，保持零噪音', () => {
    expect(
      resolveRemoteHostPill({
        showHost: false,
        hostId: 'host-linux',
        remoteHost: { name: 'prod-linux', platform: 'linux' },
      }),
    ).toBeNull()

    expect(
      resolveRemoteHostPill({
        showHost: true,
        hostId: null,
        remoteHost: null,
      }),
    ).toBeNull()
  })

  it('多机视图下的远端主机返回名称、平台与离线状态供轻胶囊渲染', () => {
    expect(
      resolveRemoteHostPill({
        showHost: true,
        hostId: 'host-linux',
        remoteHost: { name: 'prod-linux', platform: 'linux' },
        away: false,
      }),
    ).toEqual({
      name: 'prod-linux',
      platform: 'linux',
      away: false,
    })

    expect(
      resolveRemoteHostPill({
        showHost: true,
        hostId: 'host-gpu',
        remoteHost: { name: 'gpu-server-01', platform: 'linux' },
        away: true,
      }),
    ).toEqual({
      name: 'gpu-server-01',
      platform: 'linux',
      away: true,
    })
  })

  it('远端主机缺失或名称为空白时返回 null，避免渲染空胶囊', () => {
    expect(
      resolveRemoteHostPill({
        showHost: true,
        hostId: 'host-missing',
        remoteHost: null,
      }),
    ).toBeNull()

    expect(
      resolveRemoteHostPill({
        showHost: true,
        hostId: 'host-blank',
        remoteHost: { name: '   ', platform: 'darwin' },
      }),
    ).toBeNull()
  })
})

describe('resolveSessionCardAttribution', () => {
  it('本机会话返回真实本机名、本机平台与所属项目名', () => {
    expect(
      resolveSessionCardAttribution({
        hostId: null,
        localHostName: 'friendMac',
        localPlatform: 'darwin',
        remoteHost: null,
        unknownHostLabel: 'Other computer',
        projectName: 'KettuAI',
        scratch: false,
        noProjectLabel: 'No project',
      }),
    ).toEqual({
      hostName: 'friendMac',
      platform: 'darwin',
      projectName: 'KettuAI',
    })
  })

  it('远端会话返回远端机器名、平台与项目名；远端缺失时回退未知标签', () => {
    expect(
      resolveSessionCardAttribution({
        hostId: 'host-linux',
        localHostName: 'friendMac',
        localPlatform: 'darwin',
        remoteHost: { name: 'prod-linux', platform: 'linux' },
        unknownHostLabel: 'Other computer',
        projectName: 'cloud-worker',
        scratch: false,
        noProjectLabel: 'No project',
      }),
    ).toEqual({
      hostName: 'prod-linux',
      platform: 'linux',
      projectName: 'cloud-worker',
    })

    expect(
      resolveSessionCardAttribution({
        hostId: 'host-gone',
        localHostName: 'friendMac',
        localPlatform: 'darwin',
        remoteHost: null,
        unknownHostLabel: 'Other computer',
        projectName: null,
        scratch: false,
        noProjectLabel: 'No project',
      }),
    ).toEqual({
      hostName: 'Other computer',
      platform: 'linux',
      projectName: null,
    })
  })

  it('无项目临时会话回退至本地化 No project 标签', () => {
    expect(
      resolveSessionCardAttribution({
        hostId: null,
        localHostName: 'friendMac',
        localPlatform: 'darwin',
        remoteHost: null,
        unknownHostLabel: 'Other computer',
        projectName: undefined,
        scratch: true,
        noProjectLabel: 'No project',
      }),
    ).toEqual({
      hostName: 'friendMac',
      platform: 'darwin',
      projectName: 'No project',
    })
  })
})
