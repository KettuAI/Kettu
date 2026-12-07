import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isWindowsAdapterUp,
  isWindowsExplicitVirtualOrTunnelAdapter,
  isWindowsLoopbackAdapter,
  isWindowsPhysicalAdapter,
  parseWindowsNetworkSnapshot,
  resolveWindowsNetstatPath,
  resolveWindowsPowerShellPath,
  resolveWindowsSystemRoot,
  selectWindowsNetworkAdapters,
  selectWindowsNetworkCounters,
  WINDOWS_NET_ONESHOT_SCRIPT,
  WINDOWS_NET_SAMPLER_SCRIPT,
  WindowsNetworkSampler,
  windowsNetworkRates,
  type SpawnProcess,
  type WindowsNetworkAdapter,
} from './windows-network'

function adapter(overrides: Partial<WindowsNetworkAdapter> = {}): WindowsNetworkAdapter {
  return {
    id: '{11111111-1111-1111-1111-111111111111}',
    name: 'WLAN',
    description: 'Intel(R) Wi-Fi 6E AX211 160MHz',
    receivedBytes: 1_000_000,
    sentBytes: 500_000,
    status: 'Up',
    interfaceType: 'Wireless80211',
    hardwareInterface: true,
    virtual: false,
    pnpDeviceId: 'PCI\\VEN_8086&DEV_51F0&SUBSYS_00948086&REV_01\\3&11583659&0&A3',
    hidden: false,
    ...overrides,
  }
}

interface FakeChildHandle {
  child: ChildProcess
  stdout: PassThrough
  stderr: PassThrough
  stdinChunks: string[]
  killed: boolean
  emitExit: (code?: number | null) => void
  emitError: (error: Error) => void
}

function createFakeChild(): FakeChildHandle {
  const emitter = new EventEmitter()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const stdinChunks: string[] = []
  stdin.on('data', (chunk: Buffer | string) => {
    stdinChunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
  })

  const handle: FakeChildHandle = {
    child: null as unknown as ChildProcess,
    stdout,
    stderr,
    stdinChunks,
    killed: false,
    emitExit: (code = 0) => {
      Object.defineProperty(child, 'exitCode', { value: code, configurable: true })
      emitter.emit('exit', code, null)
    },
    emitError: (error: Error) => {
      emitter.emit('error', error)
    },
  }

  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    exitCode: null as number | null,
    killed: false,
    kill: () => {
      handle.killed = true
      Object.defineProperty(child, 'killed', { value: true, configurable: true })
      return true
    },
  }) as unknown as ChildProcess
  handle.child = child
  return handle
}

describe('Windows 路径与 PowerShell 脚本安全约束', () => {
  it('大小写不敏感地解析 SystemRoot / windir 环境变量并生成可执行路径', () => {
    expect(resolveWindowsSystemRoot({ SystemRoot: 'D:\\Windows' })).toBe('D:\\Windows')
    expect(resolveWindowsSystemRoot({ SYSTEMROOT: 'E:\\Win11' })).toBe('E:\\Win11')
    expect(resolveWindowsSystemRoot({ windir: 'F:\\WINNT' })).toBe('F:\\WINNT')
    expect(resolveWindowsSystemRoot({})).toBe('C:\\Windows')

    expect(resolveWindowsPowerShellPath({ SYSTEMROOT: 'D:\\Windows' })).toBe(
      'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    )
    expect(resolveWindowsNetstatPath({ windir: 'D:\\Windows' })).toBe(
      'D:\\Windows\\System32\\netstat.exe',
    )
  })

  it('PowerShell 脚本不含双引号、反引号与换行，避免 Windows argv 转义问题', () => {
    expect(WINDOWS_NET_SAMPLER_SCRIPT).not.toMatch(/["`\r\n]/)
    expect(WINDOWS_NET_ONESHOT_SCRIPT).not.toMatch(/["`\r\n]/)
  })
})

describe('Windows 物理与虚拟 / TUN / VPN 适配器精准过滤', () => {
  it('识别并永久排除各类 Loopback 适配器', () => {
    expect(
      isWindowsLoopbackAdapter(
        adapter({
          name: 'Loopback Pseudo-Interface 1',
          description: 'Software Loopback Interface 1',
          interfaceType: 'Loopback',
        }),
      ),
    ).toBe(true)
    expect(
      isWindowsLoopbackAdapter(
        adapter({
          name: '本地回环',
          description: 'Microsoft KM-TEST Loopback Adapter',
          interfaceType: 24,
        }),
      ),
    ).toBe(true)
    expect(
      isWindowsLoopbackAdapter(
        adapter({
          name: 'Npcap',
          description: 'Npcap Loopback Adapter',
          interfaceType: 'Ethernet',
        }),
      ),
    ).toBe(true)
    expect(isWindowsLoopbackAdapter(adapter())).toBe(false)
  })

  it('精准过滤常见代理 TUN / VPN / Hyper-V / WSL / VMware / VirtualBox / Docker 虚拟适配器（即使缺失 CIM 元数据）', () => {
    const virtualCases: Partial<WindowsNetworkAdapter>[] = [
      // Clash / Mihomo / sing-box / v2rayN / Wintun
      {
        name: 'Mihomo',
        description: 'Wintun Userspace Tunnel',
        interfaceType: '53',
      },
      {
        name: 'Meta',
        description: 'Wintun Userspace Tunnel',
        interfaceType: 'Unknown',
      },
      {
        name: 'Clash',
        description: 'Clash Tunnel',
        interfaceType: 'Ethernet',
      },
      {
        name: 'sing-tun',
        description: 'sing-tun',
        interfaceType: '53',
      },
      {
        name: 'FlClash',
        description: 'Wintun Userspace Tunnel',
        interfaceType: 53,
      },
      // Tailscale / WireGuard / OpenVPN / WARP / ZeroTier / EasyTier / 企业 VPN
      {
        name: 'Tailscale',
        description: 'Tailscale Tunnel',
        interfaceType: '53',
      },
      {
        name: 'wg0',
        description: 'WireGuard Tunnel',
        interfaceType: '53',
      },
      {
        name: '本地连接',
        description: 'TAP-Windows Adapter V9',
        interfaceType: 'Ethernet',
      },
      {
        name: 'OpenVPN Data Channel Offload',
        description: 'OpenVPN Data Channel Offload',
        interfaceType: 'Ethernet',
      },
      {
        name: 'CloudflareWARP',
        description: 'Cloudflare WARP',
        interfaceType: '53',
      },
      {
        name: 'ZeroTier One [a1b2c3d4]',
        description: 'ZeroTier Virtual Port',
        interfaceType: 'Ethernet',
      },
      {
        name: 'EasyTier',
        description: 'Wintun Userspace Tunnel',
        interfaceType: '53',
      },
      {
        name: '公司 VPN',
        description: 'Cisco AnyConnect Virtual Miniport Adapter for Windows x64',
        interfaceType: 'Ethernet',
      },
      // Hyper-V / WSL / VMware / VirtualBox / Docker / Wi-Fi Direct / Teredo
      {
        name: 'vEthernet (WSL (Hyper-V firewall))',
        description: 'Hyper-V Virtual Ethernet Adapter #2',
        interfaceType: 'Ethernet',
      },
      {
        name: 'vEthernet (Default Switch)',
        description: 'Hyper-V Virtual Ethernet Adapter',
        interfaceType: 'Ethernet',
      },
      {
        name: 'VMware Network Adapter VMnet8',
        description: 'VMware Virtual Ethernet Adapter for VMnet8',
        interfaceType: 'Ethernet',
      },
      {
        name: 'VirtualBox Host-Only Network',
        description: 'VirtualBox Host-Only Ethernet Adapter',
        interfaceType: 'Ethernet',
      },
      {
        name: '本地连接* 11',
        description: 'Microsoft Wi-Fi Direct Virtual Adapter #2',
        interfaceType: 'Wireless80211',
      },
      {
        name: 'Teredo Tunneling Pseudo-Interface',
        description: 'Microsoft Teredo Tunneling Adapter',
        interfaceType: 'Tunnel',
      },
      {
        name: '以太网 9',
        description: 'Microsoft Kernel Debug Network Adapter',
        interfaceType: 'Ethernet',
      },
      {
        name: '网桥',
        description: 'Microsoft Network Adapter Multiplexor Driver',
        interfaceType: 'Ethernet',
      },
    ]

    for (const item of virtualCases) {
      const candidate = adapter({
        hardwareInterface: null,
        virtual: null,
        pnpDeviceId: null,
        hidden: null,
        ...item,
      })
      expect(
        isWindowsPhysicalAdapter(candidate),
        `应排除虚拟适配器: ${candidate.name} (${candidate.description})`,
      ).toBe(false)
    }
  })

  it('保留真实物理网卡（Wi-Fi / 有线 / USB 扩展坞 / 手机共享）及标准 PCI 虚拟化云主机主网卡', () => {
    const physicalCases: Partial<WindowsNetworkAdapter>[] = [
      {
        name: 'WLAN',
        description: 'Intel(R) Wi-Fi 6E AX211 160MHz',
        interfaceType: 71,
        pnpDeviceId: 'PCI\\VEN_8086&DEV_51F0\\3&11583659&0&A3',
      },
      {
        name: '以太网',
        description: 'Realtek PCIe 2.5GbE Family Controller',
        interfaceType: 6,
        pnpDeviceId: 'PCI\\VEN_10EC&DEV_8125\\4&21A8',
      },
      {
        name: '以太网 2',
        description: 'ASIX AX88179 USB 3.0 to Gigabit Ethernet Adapter',
        interfaceType: 6,
        pnpDeviceId: 'USB\\VID_0B95&PID_1790\\000001',
      },
      {
        name: '以太网 3',
        description: 'Apple Mobile Device Ethernet',
        interfaceType: 6,
        pnpDeviceId: 'USB\\VID_05AC&PID_12A8\\000001',
      },
      {
        name: 'Ethernet',
        description: 'Red Hat VirtIO Ethernet Adapter',
        interfaceType: 6,
        pnpDeviceId: 'PCI\\VEN_1AF4&DEV_1000\\3&13C0B0C5&0&18',
      },
      {
        name: 'Ethernet0',
        description: 'vmxnet3 Ethernet Adapter',
        interfaceType: 6,
        pnpDeviceId: 'PCI\\VEN_15AD&DEV_07B0\\4&1A2B3C',
      },
      {
        name: 'Ethernet',
        description: 'Amazon Elastic Network Adapter',
        interfaceType: 6,
        pnpDeviceId: 'PCI\\VEN_1D0F&DEV_EC20\\3&214365',
      },
      {
        name: '以太网',
        description: 'Intel(R) 82599 Virtual Function',
        interfaceType: 6,
        hardwareInterface: true,
        virtual: false,
        pnpDeviceId: 'PCI\\VEN_8086&DEV_10ED\\3&214365',
      },
    ]

    for (const item of physicalCases) {
      const candidate = adapter(item)
      expect(
        isWindowsPhysicalAdapter(candidate),
        `应保留物理/主网卡: ${candidate.name} (${candidate.description})`,
      ).toBe(true)
    }
  })

  it('依靠 CIM HardwareInterface=false 与 SWD/ROOT PnP 总线排除未知名称的冷门代理 TUN', () => {
    const unknownTun = adapter({
      id: '{22222222-2222-2222-2222-222222222222}',
      name: '公司内网加速',
      description: 'Acme SoftNIC Driver',
      interfaceType: 6,
      hardwareInterface: false,
      virtual: false,
      pnpDeviceId: 'SWD\\ACME_TUN\\0001',
    })
    expect(isWindowsExplicitVirtualOrTunnelAdapter(unknownTun)).toBe(true)
    expect(isWindowsPhysicalAdapter(unknownTun)).toBe(false)
  })

  it('代理开启场景（物理网卡 + Wintun + WSL 同传同份流量）仅保留物理网卡，速率不翻倍', () => {
    const wifiId = '{AAAAAAAA-0000-0000-0000-000000000001}'
    const tunId = '{BBBBBBBB-0000-0000-0000-000000000002}'
    const wslId = '{CCCCCCCC-0000-0000-0000-000000000003}'
    const loId = '{DDDDDDDD-0000-0000-0000-000000000004}'

    const frame1 = selectWindowsNetworkCounters([
      adapter({ id: wifiId, name: 'WLAN', receivedBytes: 100_000_000, sentBytes: 10_000_000 }),
      adapter({
        id: tunId,
        name: 'Mihomo',
        description: 'Wintun Userspace Tunnel',
        interfaceType: 53,
        hardwareInterface: false,
        virtual: false,
        pnpDeviceId: 'SWD\\Wintun\\1',
        receivedBytes: 100_000_000,
        sentBytes: 10_000_000,
      }),
      adapter({
        id: wslId,
        name: 'vEthernet (WSL)',
        description: 'Hyper-V Virtual Ethernet Adapter',
        interfaceType: 6,
        hardwareInterface: false,
        virtual: true,
        pnpDeviceId: 'ROOT\\VMS_MP\\0001',
        receivedBytes: 50_000_000,
        sentBytes: 5_000_000,
      }),
      adapter({
        id: loId,
        name: 'Loopback Pseudo-Interface 1',
        description: 'Software Loopback Interface 1',
        interfaceType: 24,
        hardwareInterface: false,
        virtual: true,
        receivedBytes: 999_999_999,
        sentBytes: 999_999_999,
      }),
    ])

    const frame2 = selectWindowsNetworkCounters([
      adapter({ id: wifiId, name: 'WLAN', receivedBytes: 120_000_000, sentBytes: 14_000_000 }),
      adapter({
        id: tunId,
        name: 'Mihomo',
        description: 'Wintun Userspace Tunnel',
        interfaceType: 53,
        hardwareInterface: false,
        virtual: false,
        pnpDeviceId: 'SWD\\Wintun\\1',
        receivedBytes: 120_000_000,
        sentBytes: 14_000_000,
      }),
      adapter({
        id: wslId,
        name: 'vEthernet (WSL)',
        description: 'Hyper-V Virtual Ethernet Adapter',
        interfaceType: 6,
        hardwareInterface: false,
        virtual: true,
        pnpDeviceId: 'ROOT\\VMS_MP\\0001',
        receivedBytes: 60_000_000,
        sentBytes: 7_000_000,
      }),
      adapter({
        id: loId,
        name: 'Loopback Pseudo-Interface 1',
        description: 'Software Loopback Interface 1',
        interfaceType: 24,
        hardwareInterface: false,
        virtual: true,
        receivedBytes: 1_100_000_000,
        sentBytes: 1_100_000_000,
      }),
    ])

    expect([...frame1.keys()]).toEqual([wifiId])
    expect(
      windowsNetworkRates({ at: 1_000, values: frame1 }, { at: 3_000, values: frame2 }),
    ).toEqual([10_000_000, 2_000_000])
  })

  it('纯云主机 / VM 环境下执行二级与三级安全兜底，绝不恒显示 0 B/s 且仍排除 Loopback', () => {
    // 二级兜底：Azure / Hyper-V Guest 主网卡被标为 Virtual=true，同时开启了 Tailscale TUN
    const vmMain = adapter({
      id: '{VM-MAIN}',
      name: '以太网',
      description: 'Microsoft Hyper-V Network Adapter',
      interfaceType: 6,
      hardwareInterface: false,
      virtual: true,
      pnpDeviceId: 'VMBUS\\{F8615163-DF3E-46C5-913F-F2D2F965ED0E}',
      receivedBytes: 5_000_000,
      sentBytes: 1_000_000,
    })
    const vmTun = adapter({
      id: '{VM-TUN}',
      name: 'Tailscale',
      description: 'Tailscale Tunnel',
      interfaceType: 53,
      hardwareInterface: false,
      virtual: true,
      pnpDeviceId: 'SWD\\Wintun\\0',
      receivedBytes: 5_000_000,
      sentBytes: 1_000_000,
    })
    const vmLoopback = adapter({
      id: '{VM-LO}',
      name: 'Loopback Pseudo-Interface 1',
      description: 'Software Loopback Interface 1',
      interfaceType: 24,
      receivedBytes: 9_000_000,
      sentBytes: 9_000_000,
    })

    const tier2 = selectWindowsNetworkAdapters([vmMain, vmTun, vmLoopback])
    expect(tier2.map((item) => item.id)).toEqual(['{VM-MAIN}'])

    // 三级终极兜底：极端容器/沙箱中所有活跃非 Loopback 网卡都触发了明确虚拟特征
    const sandboxOnly = adapter({
      id: '{SANDBOX-NIC}',
      name: 'vEthernet (Cloud)',
      description: 'Hyper-V Virtual Ethernet Adapter',
      interfaceType: 6,
      hardwareInterface: false,
      virtual: true,
      pnpDeviceId: 'ROOT\\VMS_MP\\0000',
      hidden: false,
      receivedBytes: 8_000_000,
      sentBytes: 2_000_000,
    })
    const hiddenFilter = adapter({
      id: '{HIDDEN-FILTER}',
      name: 'WFP Filter',
      description: 'WFP Native MAC Layer LightWeight Filter',
      interfaceType: 53,
      hardwareInterface: false,
      virtual: true,
      hidden: true,
      receivedBytes: 8_000_000,
      sentBytes: 2_000_000,
    })
    const tier3 = selectWindowsNetworkAdapters([sandboxOnly, hiddenFilter, vmLoopback])
    expect(tier3.map((item) => item.id)).toEqual(['{SANDBOX-NIC}'])
  })

  it('存在未插线 Down 物理网卡与 Up 云主机虚拟网卡时，以活跃池触发兜底；全断网时保留物理网卡平滑归零', () => {
    const downPhysical = adapter({
      id: '{DOWN-ETH}',
      name: '以太网',
      description: 'Realtek PCIe GbE Family Controller',
      status: 'Down',
      receivedBytes: 0,
      sentBytes: 0,
    })
    const upCloudNic = adapter({
      id: '{UP-CLOUD}',
      name: 'CloudNet',
      description: 'Microsoft Hyper-V Network Adapter',
      status: 'Up',
      hardwareInterface: false,
      virtual: true,
      pnpDeviceId: 'VMBUS\\{1}',
      receivedBytes: 20_000_000,
      sentBytes: 4_000_000,
    })
    expect(selectWindowsNetworkAdapters([downPhysical, upCloudNic]).map((a) => a.id)).toEqual([
      '{UP-CLOUD}',
    ])

    // 全部 Down（断网）时，回退至物理网卡以便平滑展示 0 B/s
    const downTun = adapter({
      id: '{DOWN-TUN}',
      name: 'Clash',
      description: 'Wintun Userspace Tunnel',
      status: 'Down',
      hardwareInterface: false,
      virtual: true,
    })
    expect(selectWindowsNetworkAdapters([downPhysical, downTun]).map((a) => a.id)).toEqual([
      '{DOWN-ETH}',
    ])
  })

  it('兼容识别各类状态字符串与 CIM 数值状态', () => {
    expect(isWindowsAdapterUp('Up')).toBe(true)
    expect(isWindowsAdapterUp('up')).toBe(true)
    expect(isWindowsAdapterUp(1)).toBe(true)
    expect(isWindowsAdapterUp('1')).toBe(true)
    expect(isWindowsAdapterUp(undefined)).toBe(true)
    expect(isWindowsAdapterUp('')).toBe(true)
    expect(isWindowsAdapterUp('Down')).toBe(false)
    expect(isWindowsAdapterUp(2)).toBe(false)
    expect(isWindowsAdapterUp('Disconnected')).toBe(false)
  })
})

describe('parseWindowsNetworkSnapshot 解析健壮性', () => {
  it('解析 PowerShell 5.1 转义中文、多空格接口名、大整数字段及单对象/数组格式', () => {
    // 模拟 PowerShell 5.1 ConvertTo-Json 对中文转义（\u4ee5\u592a\u7f51 = 以太网）
    const ps51Output =
      '{"items":[{"id":"{a1}","name":"\\u4ee5\\u592a\\u7f51  2","description":"Realtek PCIe 2.5GbE Family Controller","status":"Up","interfaceType":6,"receivedBytes":"9007199254740000","sentBytes":123456789,"hardwareInterface":true,"virtual":false,"pnpDeviceId":"PCI\\\\VEN_10EC&DEV_8125","hidden":false},{"id":"{bad-neg}","name":"Bad","description":"Broken","receivedBytes":-10,"sentBytes":20}]}'
    const parsed = parseWindowsNetworkSnapshot(ps51Output)
    expect(parsed).toEqual([
      {
        id: '{a1}',
        name: '以太网  2',
        description: 'Realtek PCIe 2.5GbE Family Controller',
        status: 'Up',
        interfaceType: 6,
        receivedBytes: 9_007_199_254_740_000,
        sentBytes: 123_456_789,
        hardwareInterface: true,
        virtual: false,
        pnpDeviceId: 'PCI\\VEN_10EC&DEV_8125',
        hidden: false,
      },
    ])

    // 单对象解包（PowerShell 单元素管道常见行为）
    const singleObj = JSON.stringify({
      items: {
        id: '{single}',
        name: 'WLAN',
        description: 'Intel Wi-Fi',
        receivedBytes: 100,
        sentBytes: 50,
      },
    })
    expect(parseWindowsNetworkSnapshot(singleObj)).toHaveLength(1)

    // 裸数组与非法 JSON
    expect(parseWindowsNetworkSnapshot('[]')).toEqual([])
    expect(parseWindowsNetworkSnapshot('')).toBeNull()
    expect(parseWindowsNetworkSnapshot('Get-CimInstance : Access denied')).toBeNull()
  })
})

describe('windowsNetworkRates 差分与异常处理', () => {
  it('正常汇总共享接口速率，忽略新上线接口避免首帧尖峰', () => {
    const from = {
      at: 1_000,
      values: new Map<string, [number, number]>([
        ['{ETH}', [1_000, 500]],
        ['{WIFI}', [2_000, 1_000]],
      ]),
    }
    const to = {
      at: 3_000,
      values: new Map<string, [number, number]>([
        ['{ETH}', [9_000, 2_500]],
        ['{WIFI}', [4_000, 3_000]],
        // 刚插上的 USB 网卡：首帧不计入差值
        ['{USB}', [50_000_000, 10_000_000]],
      ]),
    }
    expect(windowsNetworkRates(from, to)).toEqual([5_000, 2_000])
  })

  it('单张网卡计数器重置或溢出时将负差值钳制为 0，且不连累其他正常物理网卡', () => {
    const from = {
      at: 0,
      values: new Map<string, [number, number]>([
        ['{ETH}', [10_000, 4_000]],
        ['{WIFI}', [4_294_967_000, 500_000]],
      ]),
    }
    const to = {
      at: 2_000,
      values: new Map<string, [number, number]>([
        ['{ETH}', [30_000, 8_000]], // +20_000 rx, +4_000 tx -> 10_000 / 2_000 B/s
        ['{WIFI}', [200, 100]], // 重置回绕 -> 钳制为 0 / 0
      ]),
    }
    expect(windowsNetworkRates(from, to)).toEqual([10_000, 2_000])

    // 仅单张网卡回绕时返回 [0, 0] 而非负数或尖峰
    expect(
      windowsNetworkRates(
        { at: 0, values: new Map([['{WIFI}', [5_000_000, 1_000_000]]]) },
        { at: 2_000, values: new Map([['{WIFI}', [100, 50]]]) },
      ),
    ).toEqual([0, 0])
  })

  it('时间间隔非正或无共享接口时返回 null', () => {
    const a = { at: 1_000, values: new Map<string, [number, number]>([['{A}', [100, 100]]]) }
    const b = { at: 1_000, values: new Map<string, [number, number]>([['{A}', [200, 200]]]) }
    const c = { at: 3_000, values: new Map<string, [number, number]>([['{B}', [200, 200]]]) }
    expect(windowsNetworkRates(a, b)).toBeNull()
    expect(windowsNetworkRates(a, c)).toBeNull()
  })
})

describe('WindowsNetworkSampler 常驻协议与生命周期', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('懒启动唯一 PowerShell 子进程并在多轮采样中复用，支持拆包/粘包/杂音过滤与 UTF-8 中文', async () => {
    const handles: FakeChildHandle[] = []
    const spawnProcess: SpawnProcess = vi.fn(() => {
      const h = createFakeChild()
      handles.push(h)
      return h.child
    })
    let now = 10_000
    const sampler = new WindowsNetworkSampler({
      env: { SystemRoot: 'C:\\Windows' },
      spawnProcess,
      now: () => now,
      metaRefreshMs: 60_000,
    })

    // 第 1 轮采样：模拟杂音行 + UTF-8 中文拆包
    const p1 = sampler.sample()
    expect(spawnProcess).toHaveBeenCalledTimes(1)
    expect(handles[0]!.stdinChunks.join('')).toBe('SAMPLE 1\n')

    const payload1 = JSON.stringify({
      items: [adapter({ id: '{A}', name: '以太网', receivedBytes: 1_000, sentBytes: 500 })],
    })
    const line1 = `KETTU_NET_OK 1 ${payload1}\r\n`
    const mid = Math.floor(line1.length / 2)
    handles[0]!.stdout.write('WARNING: benign module banner\r\n')
    handles[0]!.stdout.write(line1.slice(0, mid))
    handles[0]!.stdout.write(line1.slice(mid))

    const r1 = await p1
    expect(r1?.[0]?.name).toBe('以太网')
    expect(r1?.[0]?.receivedBytes).toBe(1_000)

    // 第 2 轮热采样（2s 后）：复用同一子进程，发送 SAMPLE 2
    now += 2_000
    const p2 = sampler.sample()
    expect(spawnProcess).toHaveBeenCalledTimes(1)
    expect(handles[0]!.stdinChunks.join('')).toContain('SAMPLE 2\n')
    handles[0]!.stdout.write(
      `KETTU_NET_OK 2 ${JSON.stringify({ items: [adapter({ id: '{A}', name: '以太网', receivedBytes: 5_000, sentBytes: 1_500 })] })}\n`,
    )
    const r2 = await p2
    expect(r2?.[0]?.receivedBytes).toBe(5_000)

    // 第 3 轮（超过 60s）：自动发送 REFRESH 3 刷新 CIM 元数据
    now += 61_000
    const p3 = sampler.sample()
    expect(handles[0]!.stdinChunks.join('')).toContain('REFRESH 3\n')
    handles[0]!.stdout.write(
      `KETTU_NET_OK 3 ${JSON.stringify({ items: [adapter({ id: '{A}', name: '以太网', receivedBytes: 9_000, sentBytes: 2_500 })] })}\n`,
    )
    const r3 = await p3
    expect(r3?.[0]?.receivedBytes).toBe(9_000)

    // close() 发送 QUIT 优雅关闭
    sampler.close()
    expect(handles[0]!.stdinChunks.join('')).toContain('QUIT\n')
  })

  it('发现缺失 CIM 元数据的新接口后在冷却期满自动触发 REFRESH', async () => {
    const handles: FakeChildHandle[] = []
    let now = 1_000
    const sampler = new WindowsNetworkSampler({
      spawnProcess: () => {
        const h = createFakeChild()
        handles.push(h)
        return h.child
      },
      now: () => now,
      metaRefreshMs: 60_000,
      metaMissingRetryMs: 10_000,
    })

    // 首次返回一张缺元数据的新接口
    const p1 = sampler.sample()
    handles[0]!.stdout.write(
      `KETTU_NET_OK 1 ${JSON.stringify({
        items: [
          adapter({
            id: '{NEW-TUN}',
            name: 'NewTun',
            hardwareInterface: null,
            virtual: null,
            pnpDeviceId: null,
          }),
        ],
      })}\n`,
    )
    await p1

    // 5s 后未满 10s，仍发 SAMPLE
    now += 5_000
    const p2 = sampler.sample()
    expect(handles[0]!.stdinChunks.at(-1)).toBe('SAMPLE 2\n')
    handles[0]!.stdout.write(
      `KETTU_NET_OK 2 ${JSON.stringify({
        items: [
          adapter({
            id: '{NEW-TUN}',
            name: 'NewTun',
            hardwareInterface: null,
            virtual: null,
            pnpDeviceId: null,
          }),
        ],
      })}\n`,
    )
    await p2

    // 再过 6s（距上次刷新 11s >= 10s），自动发 REFRESH
    now += 6_000
    const p3 = sampler.sample()
    expect(handles[0]!.stdinChunks.at(-1)).toBe('REFRESH 3\n')
    handles[0]!.stdout.write(`KETTU_NET_OK 3 ${JSON.stringify({ items: [adapter()] })}\n`)
    await p3

    sampler.close()
  })

  it('子进程返回错误、超时或异常退出时安全销毁并返回 null', async () => {
    vi.useFakeTimers()
    const handles: FakeChildHandle[] = []
    const sampler = new WindowsNetworkSampler({
      spawnProcess: () => {
        const h = createFakeChild()
        handles.push(h)
        return h.child
      },
      firstTimeoutMs: 500,
      timeoutMs: 300,
    })

    // 超时场景：销毁卡死进程并返回 null
    const timedOut = sampler.sample()
    await vi.advanceTimersByTimeAsync(600)
    expect(await timedOut).toBeNull()
    expect(handles[0]!.killed).toBe(true)

    // 下次采样自动重建进程；返回 KETTU_NET_ERR 时返回 null
    const errored = sampler.sample()
    expect(handles).toHaveLength(2)
    handles[1]!.stdout.write('KETTU_NET_ERR 2\n')
    expect(await errored).toBeNull()

    // 进程异常退出时返回 null
    const crashed = sampler.sample()
    handles[1]!.emitExit(1)
    expect(await crashed).toBeNull()

    sampler.close()
  })
})
