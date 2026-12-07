import { describe, expect, it } from 'vitest'
import {
  applyBuiltinPreset,
  BUILTIN_GROUP_SKILL,
  BUILTIN_SKILL_GROUP,
  isBuiltinToolDisabled,
  isKettuBuiltinGroup,
  KETTU_BUILTIN_GROUPS,
  matchBuiltinPreset,
  toggleBuiltinGroup,
  toggleBuiltinTool,
} from './kettu-builtin'

describe('Kettu 内置 MCP 两级开关纯函数', () => {
  const browserTools = ['browser_navigate', 'browser_click', 'browser_snapshot']

  it('校验能力组标识与组-技能双向映射一一对应', () => {
    for (const group of KETTU_BUILTIN_GROUPS) {
      expect(isKettuBuiltinGroup(group)).toBe(true)
    }
    expect(isKettuBuiltinGroup('plugins')).toBe(false)
    expect(isKettuBuiltinGroup('unknown')).toBe(false)
    for (const [group, skill] of Object.entries(BUILTIN_GROUP_SKILL)) {
      expect(BUILTIN_SKILL_GROUP[skill!]).toBe(group)
    }
  })

  it('整组关闭时保留旧的单工具微调，重新开启时若全被单工具关光则自动恢复全开', () => {
    const start = { disabledGroups: [], disabledTools: ['browser_click'] }
    const off = toggleBuiltinGroup(start, 'browser', browserTools, false)
    expect(off).toEqual({
      disabledGroups: ['browser'],
      disabledTools: ['browser_click'],
    })

    // 重新开启时保留未全关的单工具微调
    const restored = toggleBuiltinGroup(off, 'browser', browserTools, true)
    expect(restored).toEqual({
      disabledGroups: [],
      disabledTools: ['browser_click'],
    })

    // 若组内工具全部在 disabledTools 中，重开该组应清空该组散项恢复全开
    const allToolsInList = {
      disabledGroups: ['browser' as const],
      disabledTools: [...browserTools, 'device_list'],
    }
    const reopened = toggleBuiltinGroup(allToolsInList, 'browser', browserTools, true)
    expect(reopened).toEqual({
      disabledGroups: [],
      disabledTools: ['device_list'],
    })
  })

  it('逐个关完组内最后一个工具时自动收敛为整组关闭并清理该组散项', () => {
    let state = toggleBuiltinTool(undefined, 'browser', browserTools, 'browser_click', false)
    expect(state).toEqual({ disabledGroups: [], disabledTools: ['browser_click'] })

    state = toggleBuiltinTool(state, 'browser', browserTools, 'browser_snapshot', false)
    expect(state).toEqual({
      disabledGroups: [],
      disabledTools: ['browser_click', 'browser_snapshot'],
    })

    state = toggleBuiltinTool(state, 'browser', browserTools, 'browser_navigate', false)
    expect(state).toEqual({
      disabledGroups: ['browser'],
      disabledTools: [],
    })
  })

  it('整组关闭状态下单独开启某工具时，自动转为部分开启态', () => {
    const off = { disabledGroups: ['browser' as const], disabledTools: [] }
    const partial = toggleBuiltinTool(off, 'browser', browserTools, 'browser_navigate', true)
    expect(partial).toEqual({
      disabledGroups: [],
      disabledTools: ['browser_click', 'browser_snapshot'],
    })
    expect(isBuiltinToolDisabled(partial, 'browser', 'browser_navigate')).toBe(false)
    expect(isBuiltinToolDisabled(partial, 'browser', 'browser_click')).toBe(true)
    expect(isBuiltinToolDisabled(partial, 'plugins', 'plugin_demo_run')).toBe(false)
  })

  it('快捷预设能正确应用与反向识别，存在单工具微调时识别为自定义', () => {
    const available = new Set(KETTU_BUILTIN_GROUPS)
    const coding = applyBuiltinPreset('coding', available)
    expect(coding.disabledTools).toEqual([])
    expect(coding.disabledGroups).toContain('devices')
    expect(coding.disabledGroups).not.toContain('browser')
    expect(matchBuiltinPreset(coding, available)).toBe('coding')

    const custom = { ...coding, disabledTools: ['browser_click'] }
    expect(matchBuiltinPreset(custom, available)).toBeNull()

    const full = applyBuiltinPreset('full', available)
    expect(full).toEqual({ disabledGroups: [], disabledTools: [] })
    expect(matchBuiltinPreset(full, available)).toBe('full')
  })
})
