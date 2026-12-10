// 工作流「自定义 / 中转模型管理」的纯数据与交互逻辑：已发现模型提取、搜索过滤、去重、校验、
// 手填自定义 ID 兜底项构造、未标注与显式档位映射及 IME 回车保护判定。

import type { AgentOptions } from './agent-host'
import { LIGHT_MODEL_CHARS } from './settings'
import type { AgentId } from './thread'
import type { CustomModelTier } from './workflow'

/** 与 settings-schema.ts 中 isWorkflowCustomModels 保持一致的单智能体自定义模型数量上限。 */
export const MAX_CUSTOM_MODELS_PER_AGENT = 100

export interface DiscoveredWorkflowModel {
  /** 写入 settings.workflow.customModels 的准确模型 ID（来自 choice.value）。 */
  id: string
  /** 模型展示名称（来自 choice.name）。 */
  name: string
  /** 可选模型分组（如 provider 名称）。 */
  group: string | null
  /** 可选底层模型 ID，用于补充搜索匹配。 */
  modelId: string | null
}

export interface WorkflowCustomModelOption {
  id: string
  name: string | null
  group: string | null
  /** true 表示按用户输入生成的「使用手填 ID」兜底候选项。 */
  custom?: true
}

export type CustomModelInputIssue =
  'empty' | 'duplicate' | 'too_long' | 'invalid_chars' | 'limit_reached'

export interface CustomModelInputValidation {
  id: string
  issue: CustomModelInputIssue | null
}

export interface WorkflowCustomModelEntry {
  agentId: AgentId
  model: string
  /** 仅返回显式保存在 customModelTiers 中的档位；未保存时为 null，避免误显示为 balanced。 */
  tier: CustomModelTier | null
}

/**
 * 从当前主机缓存的 AgentOptions 中提取该智能体已知的可用模型列表（与 DefaultStepAgentChoice 同源），
 * 自动过滤 shownAs 别名并按 choice.value 去重。
 */
export function extractDiscoveredModels(
  options: AgentOptions | undefined,
): DiscoveredWorkflowModel[] {
  const modelOption = options?.config.find((o) => o.category === 'model' && o.type === 'select')
  const choices = modelOption?.choices ?? []
  const seen = new Set<string>()
  const out: DiscoveredWorkflowModel[] = []
  for (const choice of choices) {
    if (choice.shownAs !== undefined) continue
    const id = choice.value.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      name: choice.name.trim() || id,
      group: choice.group?.trim() || null,
      modelId: choice.modelId?.trim() || null,
    })
  }
  return out
}

/** 校验准备添加到指定智能体的模型 ID（空白、非法字符、长度上限、同智能体去重与数量上限）。 */
export function validateCustomModelInput(
  rawInput: string,
  savedModels: readonly string[],
): CustomModelInputValidation {
  const id = rawInput.trim()
  if (id === '') return { id: '', issue: 'empty' }
  if (id.includes('\0')) return { id, issue: 'invalid_chars' }
  if (id.length > LIGHT_MODEL_CHARS) return { id, issue: 'too_long' }
  if (savedModels.some((item) => item.trim() === id)) return { id, issue: 'duplicate' }
  if (savedModels.length >= MAX_CUSTOM_MODELS_PER_AGENT) return { id, issue: 'limit_reached' }
  return { id, issue: null }
}

/**
 * 构造模型 Combobox 的候选项列表：
 * - 先排除该智能体已保存的模型，按名称 / 模型 ID / modelId / 分组做大小写不敏感多词搜索；
 * - 若输入有效且不与已有候选 ID 完全重复，则在末尾追加「使用手填 ID」兜底项，确保列表加载中、
 *   为空或读取失败时手填自定义 / 中转模型 ID 始终可用。
 */
export function buildWorkflowCustomModelOptions(
  discovered: readonly DiscoveredWorkflowModel[],
  savedModels: readonly string[],
  rawQuery: string,
): { options: WorkflowCustomModelOption[]; validation: CustomModelInputValidation } {
  const savedSet = new Set(savedModels.map((item) => item.trim()).filter(Boolean))
  const validation = validateCustomModelInput(rawQuery, savedModels)
  const tokens = validation.id
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0)

  const suggestions: WorkflowCustomModelOption[] = []
  for (const model of discovered) {
    if (savedSet.has(model.id)) continue
    if (tokens.length > 0) {
      const haystack = [model.name, model.id, model.modelId ?? '', model.group ?? '']
        .join(' ')
        .toLowerCase()
      if (!tokens.every((token) => haystack.includes(token))) continue
    }
    suggestions.push({
      id: model.id,
      name: model.name,
      group: model.group,
    })
  }

  const options: WorkflowCustomModelOption[] =
    validation.issue === null && !suggestions.some((choice) => choice.id === validation.id)
      ? [...suggestions, { id: validation.id, name: null, group: null, custom: true }]
      : suggestions

  return { options, validation }
}

/** 将已保存的自定义模型与档位映射展开为展示行，未显式保存档位时返回 null（「未标注」）。 */
export function listWorkflowCustomModels(
  customModels: Partial<Record<AgentId, string[]>>,
  customModelTiers: Record<string, CustomModelTier>,
): WorkflowCustomModelEntry[] {
  const entries: WorkflowCustomModelEntry[] = []
  for (const [aid, list] of Object.entries(customModels)) {
    if (!Array.isArray(list)) continue
    for (const model of list) {
      const key = `${aid}:${model}`
      entries.push({
        agentId: aid as AgentId,
        model,
        tier: customModelTiers[key] ?? null,
      })
    }
  }
  return entries
}

/** 不可变添加模型到指定智能体目录，统一遵循 trim、校验与同智能体去重。 */
export function addWorkflowCustomModel(
  customModels: Partial<Record<AgentId, string[]>>,
  agentId: AgentId,
  rawModel: string,
): {
  next: Partial<Record<AgentId, string[]>>
  added: boolean
  id: string
  issue: CustomModelInputIssue | null
} {
  const existing = customModels[agentId] ?? []
  const { id, issue } = validateCustomModelInput(rawModel, existing)
  if (issue !== null) {
    return { next: customModels, added: false, id, issue }
  }
  return {
    next: { ...customModels, [agentId]: [...existing, id] },
    added: true,
    id,
    issue: null,
  }
}

/** 不可变移除指定模型及其关联档位（若该智能体列表清空则同步移除对应键）。 */
export function removeWorkflowCustomModel(
  customModels: Partial<Record<AgentId, string[]>>,
  customModelTiers: Record<string, CustomModelTier>,
  agentId: AgentId,
  model: string,
): {
  customModels: Partial<Record<AgentId, string[]>>
  customModelTiers: Record<string, CustomModelTier>
} {
  const nextList = (customModels[agentId] ?? []).filter((item) => item !== model)
  const nextCustom: Partial<Record<AgentId, string[]>> = { ...customModels }
  if (nextList.length > 0) nextCustom[agentId] = nextList
  else delete nextCustom[agentId]

  const nextTiers: Record<string, CustomModelTier> = { ...customModelTiers }
  delete nextTiers[`${agentId}:${model}`]
  return { customModels: nextCustom, customModelTiers: nextTiers }
}

/** 更新指定模型的能力档位；传入 null 表示清除标注（回到「未标注」状态）。 */
export function setWorkflowCustomModelTier(
  customModelTiers: Record<string, CustomModelTier>,
  agentId: AgentId,
  model: string,
  tier: CustomModelTier | null,
): Record<string, CustomModelTier> {
  const key = `${agentId}:${model}`
  const nextTiers: Record<string, CustomModelTier> = { ...customModelTiers }
  if (tier === null) delete nextTiers[key]
  else nextTiers[key] = tier
  return nextTiers
}

/** 判断键盘事件是否处于中文/日文/韩文 IME 组合选词阶段，避免回车误触发提交。 */
export function isImeComposingKeyEvent(event: {
  keyCode?: number
  nativeEvent?: { isComposing?: boolean }
}): boolean {
  return Boolean(event.nativeEvent?.isComposing || event.keyCode === 229)
}
