import { describe, expect, it } from 'vitest'
import { chosenHost } from '@renderer/features/account/model'
import {
  buildDesktopHostMenuPlan,
  resolveDesktopSwitcherState,
  resolveHostedHostBadge,
  resolveHostConnectionIndicator,
  resolveHostShortcutChoice,
  resolveHostSwitcherMode,
  type DesktopSwitcherHostSummary,
} from '@renderer/features/account/host-switcher-model'
import { ONLINE_HOSTS, THIS_COMPUTER } from './view'

const ONLINE_LABEL = (count: number) => `Online hosts (${count})`

const ONLINE_REMOTE: DesktopSwitcherHostSummary = {
  id: 'host-linux',
  name: 'Prod Linux',
  platform: 'linux',
  connection: { state: 'online', relay: 'https://relay.kettu.sh' },
}

const CONNECTING_REMOTE: DesktopSwitcherHostSummary = {
  id: 'host-win',
  name: 'Office PC',
  platform: 'win32',
  connection: { state: 'connecting' },
}

const OFFLINE_REMOTE: DesktopSwitcherHostSummary = {
  id: 'host-mac',
  name: 'Home Mini',
  platform: 'darwin',
  connection: { state: 'offline' },
}

describe('resolveHostSwitcherMode', () => {
  it('单机桌面端返回 desktop-single，常驻显示轻量 HostSwitcher', () => {
    expect(resolveHostSwitcherMode({ isWeb: false, isHosted: false, otherHostCount: 0 })).toBe(
      'desktop-single',
    )
  })

  it('多机桌面端返回 desktop-multi，保持完整多机切换能力', () => {
    expect(resolveHostSwitcherMode({ isWeb: false, isHosted: false, otherHostCount: 1 })).toBe(
      'desktop-multi',
    )
    expect(resolveHostSwitcherMode({ isWeb: false, isHosted: false, otherHostCount: 3 })).toBe(
      'desktop-multi',
    )
  })

  it('托管 Web 端返回 hosted-readonly，常驻显示只读主机标识', () => {
    expect(resolveHostSwitcherMode({ isWeb: true, isHosted: true, otherHostCount: 0 })).toBe(
      'hosted-readonly',
    )
    expect(resolveHostSwitcherMode({ isWeb: true, isHosted: true, otherHostCount: 2 })).toBe(
      'hosted-readonly',
    )
  })

  it('直连或自托管中继 Web 端返回 hidden，避免与左下角主机名重复', () => {
    expect(resolveHostSwitcherMode({ isWeb: true, isHosted: false, otherHostCount: 0 })).toBe(
      'hidden',
    )
    expect(resolveHostSwitcherMode({ isWeb: true, isHosted: false, otherHostCount: 2 })).toBe(
      'hidden',
    )
  })
})

describe('resolveHostConnectionIndicator', () => {
  it('在线状态显示绿色角标点、不追加行内状态短注', () => {
    expect(
      resolveHostConnectionIndicator({ state: 'online', relay: 'https://relay.kettu.sh' }),
    ).toEqual({
      dotState: 'online',
      noteKind: undefined,
      away: false,
      connecting: false,
    })
  })

  it('连接中状态显示脉冲角标点与 connecting 短注', () => {
    expect(resolveHostConnectionIndicator({ state: 'connecting' })).toEqual({
      dotState: 'connecting',
      noteKind: 'connecting',
      away: false,
      connecting: true,
    })
  })

  it('离线与已停止状态标记 away、隐藏角标点并显示 offline 短注', () => {
    expect(resolveHostConnectionIndicator({ state: 'offline' })).toEqual({
      dotState: undefined,
      noteKind: 'offline',
      away: true,
      connecting: false,
    })
    expect(resolveHostConnectionIndicator({ state: 'stopped', reason: 'removed' })).toEqual({
      dotState: undefined,
      noteKind: 'offline',
      away: true,
      connecting: false,
    })
  })

  it('连接状态缺失时返回静默状态', () => {
    expect(resolveHostConnectionIndicator(null)).toEqual({ away: false, connecting: false })
    expect(resolveHostConnectionIndicator(undefined)).toEqual({ away: false, connecting: false })
  })
})

describe('resolveHostedHostBadge', () => {
  it('展示托管 Web 所连远端主机的名称、OS 平台、在线角标与悬停状态', () => {
    expect(
      resolveHostedHostBadge({
        host: {
          name: 'Studio Mac',
          platform: 'darwin',
          connection: { state: 'online', relay: 'https://relay.kettu.sh' },
        },
        fallbackName: 'This computer',
        statusText: 'Online',
      }),
    ).toEqual({
      name: 'Studio Mac',
      platform: 'darwin',
      indicator: { dotState: 'online', noteKind: undefined, away: false, connecting: false },
      title: 'Studio Mac · Online',
    })
  })

  it('首次握手前平台未知时保持空平台标识（不误用浏览器系统）并显示连接中态', () => {
    expect(
      resolveHostedHostBadge({
        host: {
          name: 'Dev Box',
          platform: null,
          connection: { state: 'connecting' },
        },
        fallbackName: 'This computer',
        statusText: 'Connecting…',
      }),
    ).toEqual({
      name: 'Dev Box',
      platform: '',
      indicator: { dotState: 'connecting', noteKind: 'connecting', away: false, connecting: true },
      title: 'Dev Box · Connecting…',
    })
  })

  it('远端断开或被移除时展示离线标记与完整悬停状态说明', () => {
    expect(
      resolveHostedHostBadge({
        host: {
          name: 'Build Linux',
          platform: 'linux',
          connection: { state: 'offline' },
        },
        fallbackName: 'This computer',
        statusText: 'Offline · 3m ago',
      }),
    ).toEqual({
      name: 'Build Linux',
      platform: 'linux',
      indicator: { dotState: undefined, noteKind: 'offline', away: true, connecting: false },
      title: 'Build Linux · Offline · 3m ago',
    })
  })

  it('主机快照缺失或名称空白时回退至本机兜底文案', () => {
    expect(
      resolveHostedHostBadge({
        host: null,
        fallbackName: 'This computer',
        statusText: '',
      }),
    ).toEqual({
      name: 'This computer',
      platform: '',
      indicator: { away: false, connecting: false },
      title: 'This computer',
    })

    expect(
      resolveHostedHostBadge({
        host: {
          name: '   ',
          platform: 'win32',
          connection: { state: 'online', relay: 'https://relay.kettu.sh' },
        },
        fallbackName: 'Fallback Host',
        statusText: 'Online',
      }),
    ).toEqual({
      name: 'Fallback Host',
      platform: 'win32',
      indicator: { dotState: 'online', noteKind: undefined, away: false, connecting: false },
      title: 'Fallback Host · Online',
    })
  })
})

describe('resolveDesktopSwitcherState', () => {
  it('单机桌面端忽略默认 null、ONLINE_HOSTS 或陈旧远端筛选值，始终展示本机名与本机 OS 图标且不带远端绿点', () => {
    for (const filter of [null, THIS_COMPUTER, ONLINE_HOSTS, 'removed-host-id']) {
      expect(
        resolveDesktopSwitcherState({
          hosts: [],
          filter,
          selfName: 'Studio Mac',
          localPlatform: 'darwin',
          allHostsLabel: 'All hosts',
          onlineHostsLabel: ONLINE_LABEL,
        }),
      ).toEqual({
        isMultiHost: false,
        value: THIS_COMPUTER,
        selectedRemote: null,
        isAllSelected: false,
        isOnlineSelected: false,
        onlineHostCount: 1,
        onlineHostNames: ['Studio Mac'],
        name: 'Studio Mac',
        platform: 'darwin',
        indicator: { away: false, connecting: false },
      })
    }
  })

  it('多机桌面端在未筛选时平滑进入全部电脑态，选中远端或本机时保持原有完整行为', () => {
    expect(
      resolveDesktopSwitcherState({
        hosts: [ONLINE_REMOTE, OFFLINE_REMOTE],
        filter: null,
        selfName: 'Studio Mac',
        localPlatform: 'darwin',
        allHostsLabel: 'All hosts',
        onlineHostsLabel: ONLINE_LABEL,
      }),
    ).toEqual({
      isMultiHost: true,
      value: null,
      selectedRemote: null,
      isAllSelected: true,
      isOnlineSelected: false,
      onlineHostCount: 2,
      onlineHostNames: ['Studio Mac', 'Prod Linux'],
      name: 'All hosts',
      platform: null,
      indicator: { away: false, connecting: false },
    })

    expect(
      resolveDesktopSwitcherState({
        hosts: [ONLINE_REMOTE, CONNECTING_REMOTE, OFFLINE_REMOTE],
        filter: ONLINE_REMOTE.id,
        selfName: 'Studio Mac',
        localPlatform: 'darwin',
        allHostsLabel: 'All hosts',
        onlineHostsLabel: ONLINE_LABEL,
      }),
    ).toEqual({
      isMultiHost: true,
      value: ONLINE_REMOTE.id,
      selectedRemote: ONLINE_REMOTE,
      isAllSelected: false,
      isOnlineSelected: false,
      onlineHostCount: 2,
      onlineHostNames: ['Studio Mac', 'Prod Linux'],
      name: 'Prod Linux',
      platform: 'linux',
      indicator: { dotState: 'online', noteKind: undefined, away: false, connecting: false },
    })

    expect(
      resolveDesktopSwitcherState({
        hosts: [ONLINE_REMOTE, OFFLINE_REMOTE],
        filter: OFFLINE_REMOTE.id,
        selfName: 'Studio Mac',
        localPlatform: 'darwin',
        allHostsLabel: 'All hosts',
        onlineHostsLabel: ONLINE_LABEL,
      }),
    ).toEqual({
      isMultiHost: true,
      value: OFFLINE_REMOTE.id,
      selectedRemote: OFFLINE_REMOTE,
      isAllSelected: false,
      isOnlineSelected: false,
      onlineHostCount: 2,
      onlineHostNames: ['Studio Mac', 'Prod Linux'],
      name: 'Home Mini',
      platform: 'darwin',
      indicator: { dotState: undefined, noteKind: 'offline', away: true, connecting: false },
    })

    expect(
      resolveDesktopSwitcherState({
        hosts: [ONLINE_REMOTE],
        filter: THIS_COMPUTER,
        selfName: 'Studio Mac',
        localPlatform: 'darwin',
        allHostsLabel: 'All hosts',
        onlineHostsLabel: ONLINE_LABEL,
      }),
    ).toEqual({
      isMultiHost: true,
      value: THIS_COMPUTER,
      selectedRemote: null,
      isAllSelected: false,
      isOnlineSelected: false,
      onlineHostCount: 2,
      onlineHostNames: ['Studio Mac', 'Prod Linux'],
      name: 'Studio Mac',
      platform: 'darwin',
      indicator: { away: false, connecting: false },
    })
  })

  it('多机桌面端选中在线电脑态时展示实时计数、在线绿点与完整在线电脑名称列表，并随上下线动态更新', () => {
    expect(
      resolveDesktopSwitcherState({
        hosts: [ONLINE_REMOTE, CONNECTING_REMOTE, OFFLINE_REMOTE],
        filter: ONLINE_HOSTS,
        selfName: 'Studio Mac',
        localPlatform: 'darwin',
        allHostsLabel: 'All hosts',
        onlineHostsLabel: ONLINE_LABEL,
      }),
    ).toEqual({
      isMultiHost: true,
      value: ONLINE_HOSTS,
      selectedRemote: null,
      isAllSelected: false,
      isOnlineSelected: true,
      onlineHostCount: 2,
      onlineHostNames: ['Studio Mac', 'Prod Linux'],
      name: 'Online hosts (2)',
      platform: null,
      indicator: { dotState: 'online', away: false, connecting: false },
    })

    // 远端全部离线时计数自动回落为 1（仅本机在线），仍保持在线电脑筛选态不跳回全部电脑。
    expect(
      resolveDesktopSwitcherState({
        hosts: [CONNECTING_REMOTE, OFFLINE_REMOTE],
        filter: ONLINE_HOSTS,
        selfName: 'Studio Mac',
        localPlatform: 'darwin',
        allHostsLabel: 'All hosts',
        onlineHostsLabel: ONLINE_LABEL,
      }),
    ).toEqual({
      isMultiHost: true,
      value: ONLINE_HOSTS,
      selectedRemote: null,
      isAllSelected: false,
      isOnlineSelected: true,
      onlineHostCount: 1,
      onlineHostNames: ['Studio Mac'],
      name: 'Online hosts (1)',
      platform: null,
      indicator: { dotState: 'online', away: false, connecting: false },
    })

    // 离线设备重新上线后，计数与名称列表自动增长。
    const reconnected: DesktopSwitcherHostSummary = {
      ...OFFLINE_REMOTE,
      connection: { state: 'online', relay: 'https://relay.kettu.sh' },
    }
    expect(
      resolveDesktopSwitcherState({
        hosts: [ONLINE_REMOTE, reconnected],
        filter: ONLINE_HOSTS,
        selfName: 'Studio Mac',
        localPlatform: 'darwin',
        allHostsLabel: 'All hosts',
        onlineHostsLabel: ONLINE_LABEL,
      }),
    ).toEqual({
      isMultiHost: true,
      value: ONLINE_HOSTS,
      selectedRemote: null,
      isAllSelected: false,
      isOnlineSelected: true,
      onlineHostCount: 3,
      onlineHostNames: ['Studio Mac', 'Prod Linux', 'Home Mini'],
      name: 'Online hosts (3)',
      platform: null,
      indicator: { dotState: 'online', away: false, connecting: false },
    })
  })
})

describe('buildDesktopHostMenuPlan', () => {
  it('单机桌面端菜单仅保留本机状态项与添加电脑入口，不包含全部电脑、在线电脑与 Mod+1 快捷键', () => {
    expect(buildDesktopHostMenuPlan({ hosts: [], value: THIS_COMPUTER })).toEqual([
      { kind: 'self', checked: true, selectable: false },
      { kind: 'add', divider: true },
    ])
  })

  it('多机桌面端菜单在全部电脑正下方展示在线电脑 (N) 单选项，并正确标注在线数量与快捷键', () => {
    expect(
      buildDesktopHostMenuPlan({
        hosts: [ONLINE_REMOTE, CONNECTING_REMOTE, OFFLINE_REMOTE],
        value: null,
      }),
    ).toEqual([
      { kind: 'self', checked: false, shortcut: 'Mod+1', selectable: true },
      {
        kind: 'remote',
        host: ONLINE_REMOTE,
        checked: false,
        shortcut: 'Mod+2',
        indicator: { dotState: 'online', noteKind: undefined, away: false, connecting: false },
      },
      {
        kind: 'remote',
        host: CONNECTING_REMOTE,
        checked: false,
        shortcut: undefined,
        indicator: {
          dotState: 'connecting',
          noteKind: 'connecting',
          away: false,
          connecting: true,
        },
      },
      {
        kind: 'remote',
        host: OFFLINE_REMOTE,
        checked: false,
        shortcut: undefined,
        indicator: { dotState: undefined, noteKind: 'offline', away: true, connecting: false },
      },
      { kind: 'all', checked: true, totalHosts: 4, divider: true },
      { kind: 'online', checked: false, onlineHosts: 2, totalHosts: 4, divider: false },
      { kind: 'add', divider: true },
    ])
  })

  it('选中在线电脑时仅勾选在线电脑项，保持单选互斥语义', () => {
    const plan = buildDesktopHostMenuPlan({
      hosts: [ONLINE_REMOTE, OFFLINE_REMOTE],
      value: ONLINE_HOSTS,
    })
    const checkedKinds = plan
      .filter((entry) => 'checked' in entry && entry.checked)
      .map((e) => e.kind)
    expect(checkedKinds).toEqual(['online'])
    expect(plan.find((entry) => entry.kind === 'online')).toEqual({
      kind: 'online',
      checked: true,
      onlineHosts: 2,
      totalHosts: 3,
      divider: false,
    })
  })
})

describe('chosenHost', () => {
  it('识别 ONLINE_HOSTS、THIS_COMPUTER、null 与有效远端 ID，未知远端安全回退为 null', () => {
    expect(chosenHost(ONLINE_HOSTS, ['host-linux'])).toBe(ONLINE_HOSTS)
    expect(chosenHost(THIS_COMPUTER, ['host-linux'])).toBe(THIS_COMPUTER)
    expect(chosenHost(null, ['host-linux'])).toBeNull()
    expect(chosenHost('host-linux', ['host-linux'])).toBe('host-linux')
    expect(chosenHost('removed-host', ['host-linux'])).toBeNull()
  })
})

describe('resolveHostShortcutChoice', () => {
  it('单机模式下禁用 Mod+1..9 快捷键', () => {
    expect(resolveHostShortcutChoice('Digit1', [])).toBeUndefined()
    expect(resolveHostShortcutChoice('Digit2', [])).toBeUndefined()
  })

  it('多机模式下 Mod+1 选本机，Mod+2..9 选对应远端主机，越界与非数字键忽略', () => {
    const hosts = [ONLINE_REMOTE, CONNECTING_REMOTE]
    expect(resolveHostShortcutChoice('Digit1', hosts)).toBe(THIS_COMPUTER)
    expect(resolveHostShortcutChoice('Digit2', hosts)).toBe(ONLINE_REMOTE.id)
    expect(resolveHostShortcutChoice('Digit3', hosts)).toBe(CONNECTING_REMOTE.id)
    expect(resolveHostShortcutChoice('Digit4', hosts)).toBeUndefined()
    expect(resolveHostShortcutChoice('KeyA', hosts)).toBeUndefined()
  })
})
