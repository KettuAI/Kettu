import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveHostBotsSection } from '@renderer/features/sidebar/bot-group-model'
import { hostGroup } from './sessions'
import { botsGroupKey, isBotsGroupOpen, THIS_COMPUTER, toggleBotsGroup, useViewStore } from './view'

/** 轻量内存 localStorage 替身，用于校验 view:v1 折叠状态的写入与冷启动恢复。 */
function createFakeStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial))
  return {
    getItem(key: string): string | null {
      return data.has(key) ? (data.get(key) ?? null) : null
    },
    setItem(key: string, value: string): void {
      data.set(key, value)
    },
    removeItem(key: string): void {
      data.delete(key)
    },
    clear(): void {
      data.clear()
    },
    get length(): number {
      return data.size
    },
    key(index: number): string | null {
      return Array.from(data.keys())[index] ?? null
    },
  }
}

describe('多机「全部电脑」视图 Bot (N) 分组折叠与持久化 (#4570)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    useViewStore.setState({ collapsedProjects: {} })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('无 Bot 时隐藏分区；有 N 个 Bot 时渲染「Bot (N)」/「Bots (N)」标题并随折叠状态切换列表显隐', () => {
    const formatZh = (count: number) => `Bot (${count})`
    const formatEn = (count: number) => `Bots (${count})`

    // 某主机没有 Bot 时不占侧边栏空间。
    expect(
      resolveHostBotsSection({
        hostId: 'host-empty',
        botCount: 0,
        open: true,
        formatTitle: formatZh,
      }),
    ).toEqual({
      visible: false,
      count: 0,
      foldKey: 'bots:host-empty',
      open: true,
      title: '',
      showList: false,
    })

    // 有 2 个 Bot 且默认展开时，展示标题与下方 Bot 列表。
    const expanded = resolveHostBotsSection({
      hostId: null,
      botCount: 2,
      open: isBotsGroupOpen(useViewStore.getState().collapsedProjects, null),
      formatTitle: formatZh,
    })
    expect(expanded).toEqual({
      visible: true,
      count: 2,
      foldKey: `bots:${THIS_COMPUTER}`,
      open: true,
      title: 'Bot (2)',
      showList: true,
    })

    // 点击标题收起后，仍保留单行「Bot (2)」分组标题，并隐藏列表释放项目与会话空间。
    toggleBotsGroup(null)
    const collapsed = resolveHostBotsSection({
      hostId: null,
      botCount: 2,
      open: isBotsGroupOpen(useViewStore.getState().collapsedProjects, null),
      formatTitle: formatEn,
    })
    expect(collapsed).toEqual({
      visible: true,
      count: 2,
      foldKey: `bots:${THIS_COMPUTER}`,
      open: false,
      title: 'Bots (2)',
      showList: false,
    })

    // 再次点击标题恢复展开。
    toggleBotsGroup(null)
    expect(isBotsGroupOpen(useViewStore.getState().collapsedProjects, null)).toBe(true)
  })

  it('按 hostId 独立折叠与展开，多台电脑间状态互不串扰，且与主机头折叠键正交', () => {
    const localKey = botsGroupKey(null)
    const linuxKey = botsGroupKey('host-linux')
    const winKey = botsGroupKey('host-win')

    expect(localKey).toBe(`bots:${THIS_COMPUTER}`)
    expect(linuxKey).toBe('bots:host-linux')
    expect(winKey).toBe('bots:host-win')
    expect(localKey).not.toBe(hostGroup(null))
    expect(linuxKey).not.toBe(hostGroup('host-linux'))

    // 仅收起远端 Linux 主机的 Bot 分区，本机与 Windows 主机保持展开。
    toggleBotsGroup('host-linux')
    let collapsed = useViewStore.getState().collapsedProjects
    expect(isBotsGroupOpen(collapsed, null)).toBe(true)
    expect(isBotsGroupOpen(collapsed, 'host-linux')).toBe(false)
    expect(isBotsGroupOpen(collapsed, 'host-win')).toBe(true)

    // 再收起本机 Bot 分区，不影响远端 Windows 主机；同时保留既有的项目与主机折叠键。
    useViewStore.setState((s) => ({
      collapsedProjects: {
        ...s.collapsedProjects,
        '/repo/kettu': true,
        [hostGroup('host-win')]: true,
      },
    }))
    toggleBotsGroup(null)
    collapsed = useViewStore.getState().collapsedProjects
    expect(isBotsGroupOpen(collapsed, null)).toBe(false)
    expect(isBotsGroupOpen(collapsed, 'host-linux')).toBe(false)
    expect(isBotsGroupOpen(collapsed, 'host-win')).toBe(true)
    expect(collapsed['/repo/kettu']).toBe(true)
    expect(collapsed[hostGroup('host-win')]).toBe(true)

    // 展开远端 Linux 主机后，本机仍保持收起。
    toggleBotsGroup('host-linux')
    collapsed = useViewStore.getState().collapsedProjects
    expect(isBotsGroupOpen(collapsed, null)).toBe(false)
    expect(isBotsGroupOpen(collapsed, 'host-linux')).toBe(true)
    expect(collapsed[linuxKey]).toBeUndefined()
  })

  it('将按主机独立的 Bot 折叠状态持久化至 view:v1，并在冷启动重载后兼容恢复单机与多机既有记录', async () => {
    // 预置单机视图遗留的本机 Bot 折叠记录及普通项目折叠记录，模拟已有用户升级场景。
    const storage = createFakeStorage({
      'view:v1': JSON.stringify({
        collapsedProjects: {
          [`bots:${THIS_COMPUTER}`]: true,
          '/workspace/existing-project': true,
        },
      }),
    })
    vi.stubGlobal('localStorage', storage)

    // 冷启动加载 view store：旧的单机本机 Bot 折叠状态应直接生效，未记录的远端主机默认展开。
    vi.resetModules()
    const firstBoot = await import('./view')
    expect(
      firstBoot.isBotsGroupOpen(firstBoot.useViewStore.getState().collapsedProjects, null),
    ).toBe(false)
    expect(
      firstBoot.isBotsGroupOpen(firstBoot.useViewStore.getState().collapsedProjects, 'host-gpu'),
    ).toBe(true)
    expect(
      firstBoot.isBotsGroupOpen(firstBoot.useViewStore.getState().collapsedProjects, 'host-mac'),
    ).toBe(true)

    // 在多机视图中收起 host-gpu 的 Bot 分区，同时保持本机收起、host-mac 展开，等待 300ms 防抖落盘。
    firstBoot.toggleBotsGroup('host-gpu')
    vi.advanceTimersByTime(350)

    const savedRaw = storage.getItem('view:v1')
    expect(savedRaw).not.toBeNull()
    const saved = JSON.parse(savedRaw!) as { collapsedProjects?: Record<string, true> }
    expect(saved.collapsedProjects).toEqual({
      [`bots:${THIS_COMPUTER}`]: true,
      'bots:host-gpu': true,
      '/workspace/existing-project': true,
    })

    // 再次冷启动重载模块：验证按主机独立的折叠状态与原有项目折叠记录完整还原。
    vi.resetModules()
    const secondBoot = await import('./view')
    const restored = secondBoot.useViewStore.getState().collapsedProjects
    expect(secondBoot.isBotsGroupOpen(restored, null)).toBe(false)
    expect(secondBoot.isBotsGroupOpen(restored, 'host-gpu')).toBe(false)
    expect(secondBoot.isBotsGroupOpen(restored, 'host-mac')).toBe(true)
    expect(restored['/workspace/existing-project']).toBe(true)

    // 在重载后的会话中展开本机 Bot 并落盘，再次冷启动确认展开态已持久化。
    secondBoot.toggleBotsGroup(null)
    vi.advanceTimersByTime(350)

    vi.resetModules()
    const thirdBoot = await import('./view')
    const afterExpand = thirdBoot.useViewStore.getState().collapsedProjects
    expect(thirdBoot.isBotsGroupOpen(afterExpand, null)).toBe(true)
    expect(thirdBoot.isBotsGroupOpen(afterExpand, 'host-gpu')).toBe(false)
    expect(thirdBoot.isBotsGroupOpen(afterExpand, 'host-mac')).toBe(true)
  })
})
