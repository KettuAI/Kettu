// Kettu 内置 MCP 能力组与内置 Skill 的统一元数据、预设及两级开关状态归并纯函数。
// 由主进程校验、agent-host 工具裁剪与渲染层管理页共享，确保各端规则一致。

/** 支持用户按组开关的 Kettu 内置 MCP 能力组（不含由插件页独立管理的 `plugins`）。 */
export const KETTU_BUILTIN_GROUPS = [
  'artifacts',
  'genui',
  'sessions',
  'browser',
  'devices',
  'terminal',
  'workflows',
  'memory',
  'plan',
  'bots',
  'routines',
  'mcp',
  'settings',
  'marketplace',
  'computer',
  'ssh',
  'reports',
] as const

export type KettuBuiltinGroup = (typeof KETTU_BUILTIN_GROUPS)[number]

const BUILTIN_GROUP_SET: ReadonlySet<string> = new Set(KETTU_BUILTIN_GROUPS)

/** 校验给定字符串是否为有效的内置 MCP 能力组标识。 */
export function isKettuBuiltinGroup(value: unknown): value is KettuBuiltinGroup {
  return typeof value === 'string' && BUILTIN_GROUP_SET.has(value)
}

/** 内置 MCP 能力组到对应内置 `kettu-*` Skill 名称的一一映射。 */
export const BUILTIN_GROUP_SKILL: Readonly<Partial<Record<KettuBuiltinGroup, string>>> = {
  artifacts: 'kettu-artifacts',
  genui: 'kettu-genui',
  sessions: 'kettu-sessions',
  workflows: 'kettu-workflows',
  browser: 'kettu-browser',
  devices: 'kettu-devices',
  terminal: 'kettu-terminals',
  computer: 'kettu-computer-use',
  marketplace: 'kettu-marketplace',
  settings: 'kettu-settings',
  routines: 'kettu-routines',
  mcp: 'kettu-mcp',
  bots: 'kettu-bots',
  ssh: 'kettu-ssh',
}

/** 内置 `kettu-*` Skill 名称到所属内置 MCP 能力组的反向映射。 */
export const BUILTIN_SKILL_GROUP: Readonly<Record<string, KettuBuiltinGroup>> = {
  ...Object.fromEntries(
    Object.entries(BUILTIN_GROUP_SKILL).map(([group, skill]) => [
      skill,
      group as KettuBuiltinGroup,
    ]),
  ),
  // The Marketplace's tools have a second guide of their own, for writing plugins.
  'kettu-plugins': 'marketplace',
}

/** 快捷预设键名：全部开启 / 精简编码 / 极简上下文。 */
export type BuiltinMcpPresetId = 'full' | 'coding' | 'minimal'

/** 快捷预设对应的关闭分组列表（点击预设时会清空散落的单工具关闭项）。 */
export const BUILTIN_MCP_PRESETS: Readonly<
  Record<BuiltinMcpPresetId, readonly KettuBuiltinGroup[]>
> = {
  full: [],
  coding: [
    'artifacts',
    'devices',
    'computer',
    'bots',
    'routines',
    'marketplace',
    'settings',
    'mcp',
    'reports',
    'genui',
    'sessions',
    'workflows',
  ],
  minimal: [
    'artifacts',
    'genui',
    'sessions',
    'browser',
    'devices',
    'terminal',
    'workflows',
    'bots',
    'routines',
    'mcp',
    'settings',
    'marketplace',
    'computer',
    'ssh',
    'reports',
  ],
}

/** 内置 MCP 过滤配置切片（对应 `settings.mcp.kettu` 中的裁剪字段）。 */
export interface BuiltinMcpFilter {
  disabledGroups?: readonly KettuBuiltinGroup[]
  disabledTools?: readonly string[]
}

/** 归一化后的内置 MCP 过滤结果（返回无重复数组，便于持久化与比对）。 */
export interface BuiltinMcpFilterPatch {
  disabledGroups: KettuBuiltinGroup[]
  disabledTools: string[]
}

/** 判断指定内置工具在主机全局裁剪策略下是否处于禁用状态。 */
export function isBuiltinToolDisabled(
  filter: BuiltinMcpFilter | undefined,
  group: KettuBuiltinGroup | 'plugins' | undefined,
  toolName: string,
): boolean {
  if (!filter || !group || group === 'plugins') return false
  if (filter.disabledGroups?.includes(group)) return true
  if (filter.disabledTools?.includes(toolName)) return true
  return false
}

/** Whether Kettu's server still offers the tools an agent follows a terminal's output with. */
export function offersTerminalFollow(filter: BuiltinMcpFilter | undefined): boolean {
  return !['terminal_wait', 'terminal_read'].some((tool) =>
    isBuiltinToolDisabled(filter, 'terminal', tool),
  )
}

/**
 * 切换单个能力组的开关状态：
 * - 关闭整组时加入 `disabledGroups`，并保留组内原有的单工具微调以便日后恢复；
 * - 开启整组时移出 `disabledGroups`，若发现组内工具此前已被单工具项全关，则清空该组散项恢复全开。
 */
export function toggleBuiltinGroup(
  filter: BuiltinMcpFilter | undefined,
  group: KettuBuiltinGroup,
  groupToolNames: readonly string[],
  enabled: boolean,
): BuiltinMcpFilterPatch {
  const groups = new Set<KettuBuiltinGroup>(filter?.disabledGroups ?? [])
  const tools = new Set<string>(filter?.disabledTools ?? [])
  if (!enabled) {
    groups.add(group)
  } else {
    groups.delete(group)
    const activeCount = groupToolNames.filter((name) => !tools.has(name)).length
    if (groupToolNames.length > 0 && activeCount === 0) {
      for (const name of groupToolNames) tools.delete(name)
    }
  }
  return {
    disabledGroups: KETTU_BUILTIN_GROUPS.filter((id) => groups.has(id)),
    disabledTools: [...tools].sort(),
  }
}

/**
 * 切换能力组内单个工具的开关状态，保持两级状态始终无矛盾：
 * - 在开启组中关掉最后一个可用工具时，自动收敛为整组关闭并清理该组单工具散项；
 * - 在已关闭组中单独开启某个工具时，自动移出 `disabledGroups`，并将同组其余工具记入 `disabledTools`。
 */
export function toggleBuiltinTool(
  filter: BuiltinMcpFilter | undefined,
  group: KettuBuiltinGroup,
  groupToolNames: readonly string[],
  toolName: string,
  enabled: boolean,
): BuiltinMcpFilterPatch {
  const groups = new Set<KettuBuiltinGroup>(filter?.disabledGroups ?? [])
  const tools = new Set<string>(filter?.disabledTools ?? [])

  if (enabled) {
    if (groups.has(group)) {
      groups.delete(group)
      for (const name of groupToolNames) {
        if (name === toolName) tools.delete(name)
        else tools.add(name)
      }
    } else {
      tools.delete(toolName)
    }
  } else {
    if (!groups.has(group)) {
      tools.add(toolName)
      const remaining = groupToolNames.filter((name) => !tools.has(name))
      if (groupToolNames.length > 0 && remaining.length === 0) {
        groups.add(group)
        for (const name of groupToolNames) tools.delete(name)
      }
    }
  }

  return {
    disabledGroups: KETTU_BUILTIN_GROUPS.filter((id) => groups.has(id)),
    disabledTools: [...tools].sort(),
  }
}

/** 应用指定快捷预设，返回干净的分组禁用列表与空单工具禁用列表。 */
export function applyBuiltinPreset(
  preset: BuiltinMcpPresetId,
  availableGroups?: ReadonlySet<KettuBuiltinGroup>,
): BuiltinMcpFilterPatch {
  const target = BUILTIN_MCP_PRESETS[preset]
  const disabledGroups = availableGroups
    ? target.filter((group) => availableGroups.has(group))
    : [...target]
  return {
    disabledGroups: KETTU_BUILTIN_GROUPS.filter((id) => disabledGroups.includes(id)),
    disabledTools: [],
  }
}

/** 识别当前配置是否精确命中某个快捷预设；存在单工具微调时返回 null（表示自定义组合）。 */
export function matchBuiltinPreset(
  filter: BuiltinMcpFilter | undefined,
  availableGroups?: ReadonlySet<KettuBuiltinGroup>,
): BuiltinMcpPresetId | null {
  if ((filter?.disabledTools?.length ?? 0) > 0) return null
  const current = new Set(
    (filter?.disabledGroups ?? []).filter((g) => !availableGroups || availableGroups.has(g)),
  )
  for (const id of ['full', 'coding', 'minimal'] as const) {
    const expected = BUILTIN_MCP_PRESETS[id].filter(
      (g) => !availableGroups || availableGroups.has(g),
    )
    if (expected.length === current.size && expected.every((g) => current.has(g))) {
      return id
    }
  }
  return null
}
