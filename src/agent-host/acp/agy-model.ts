// Antigravity (`agy acp`) 模型配置参数校验与回退兜底：
// 防止将空串、缺省哨兵（如 `none` / `MODEL_UNSPECIFIED`）或未解析占位枚举（`MODEL_PLACEHOLDER_*`）
// 传给 `agy` 作为 `plan model`，缺失时优先回落到当前会话提供的可用默认模型。

import type { ConfigOption } from '@shared/thread'
import { isAgyPlaceholderModel, resolveAgyModelName } from './agy-proto'

const INVALID_AGY_MODEL_SENTINELS = new Set([
  'none',
  'null',
  'undefined',
  'unspecified',
  'model_unspecified',
])

/**
 * 判断候选值是否为可用于 Antigravity `plan model` 的有效模型 ID。
 * 拒绝空串/纯空白、显式缺省哨兵（`none` / `MODEL_UNSPECIFIED` 等）以及未解析占位枚举（`MODEL_PLACEHOLDER_*`）。
 */
export function isValidAgyModelId(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed === '') return false
  if (INVALID_AGY_MODEL_SENTINELS.has(trimmed.toLowerCase())) return false
  if (isAgyPlaceholderModel(trimmed)) return false
  return true
}

const AGY_POISONED_MODEL_ERROR_RE =
  /unknown\s+model\s+(?:key|id)\b|plan\s+model\s+not\s+specified|you\s+must\s+specify\s+a\s+valid\s+model|could\s+not\s+restore\s+omitted\s+model|FetchAvailableModels\s+failed|failed\s+to\s+get\s+model\s+config|尚未指定有效模型|未指定有效模型/i

/**
 * 判断报错或 stderr 文本是否表明当前 `agy acp` 子进程处于模型表未初始化/毒化状态
 * （例如启动期断网导致 `FetchAvailableModels failed`、恢复模型报 `Unknown model ID`、
 * 或执行期报 `unknown model key` / `plan model not specified`）。
 */
export function isAgyPoisonedModelError(error: unknown): boolean {
  const message =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : typeof error === 'object' &&
            error !== null &&
            'message' in error &&
            typeof (error as { message?: unknown }).message === 'string'
          ? (error as { message: string }).message
          : ''
  return message !== '' && AGY_POISONED_MODEL_ERROR_RE.test(message)
}

/**
 * Returns true when an Antigravity config snapshot indicates an empty or poisoned model table:
 * - the config list is completely empty;
 * - `requireModelOption` is set (such as on `session/new`) and no `model` option is present;
 * - or a `model` option exists with an invalid value and no valid fallback choice.
 */
export function hasEmptyAgyModelTable(
  config: readonly ConfigOption[],
  options?: { requireModelOption?: boolean },
): boolean {
  if (config.length === 0) return true
  const modelOption = agyModelOptionOf(config)
  if (!modelOption) return options?.requireModelOption === true
  if (isValidAgyModelId(modelOption.value)) return false
  return pickFallbackAgyModel(modelOption) === null
}

/** 提取配置列表中属于 Antigravity `model` 类别的选项（优先下拉选择项）。 */
export function agyModelOptionOf(config: readonly ConfigOption[]): ConfigOption | undefined {
  return (
    config.find((option) => option.category === 'model' && option.type === 'select') ??
    config.find((option) => option.category === 'model')
  )
}

/** 提取 Antigravity 配置快照中去重后的有效模型下拉选项列表。 */
export function validAgyModelChoices(
  config: readonly ConfigOption[],
): NonNullable<ConfigOption['choices']> {
  const option = agyModelOptionOf(config)
  if (!option || option.type !== 'select' || !option.choices?.length) return []
  const seen = new Set<string>()
  const valid: NonNullable<ConfigOption['choices']> = []
  for (const choice of option.choices) {
    if (!isValidAgyModelId(choice.value)) continue
    const key = choice.value.trim().toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    valid.push(choice)
  }
  return valid
}

/**
 * 判断新返回的 Antigravity 模型列表是否疑似上游间歇性退化子集：
 * 已有 2 个及以上有效模型的缓存目录时，若新配置骤减为 1 个且该模型本就在既有目录中
 * （例如上游偶发仅返回 Gemini 4 Hydrogen），则视为可疑退化，避免覆盖完整模型目录。
 */
export function isSuspiciousAgyModelShrink(
  cachedConfig: readonly ConfigOption[],
  incomingConfig: readonly ConfigOption[],
): boolean {
  const cached = validAgyModelChoices(cachedConfig)
  if (cached.length < 2) return false
  const incoming = validAgyModelChoices(incomingConfig)
  if (incoming.length !== 1) return false
  const single = incoming[0]!
  const singleValue = single.value.trim().toLowerCase()
  const singleModelId = single.modelId?.trim().toLowerCase() ?? null
  const singleName = single.name.trim().toLowerCase()
  return cached.some((choice) => {
    const choiceValue = choice.value.trim().toLowerCase()
    const choiceModelId = choice.modelId?.trim().toLowerCase() ?? null
    const choiceName = choice.name.trim().toLowerCase()
    return (
      choiceValue === singleValue ||
      (singleModelId !== null && choiceValue === singleModelId) ||
      (choiceModelId !== null && choiceModelId === singleValue) ||
      (choiceModelId !== null && singleModelId !== null && choiceModelId === singleModelId) ||
      (singleName !== '' && choiceName === singleName)
    )
  })
}

/** 判断 `optionId` 是否指向当前 Antigravity 会话的模型配置项。 */
export function isAgyModelOptionId(optionId: string, config?: readonly ConfigOption[]): boolean {
  if (optionId === 'model') return true
  return Boolean(config?.some((option) => option.id === optionId && option.category === 'model'))
}

/** 过滤掉 Antigravity 模型下拉选项中的空值、哨兵值与未解析占位枚举，避免进入缓存与菜单。 */
export function sanitizeAgyModelChoices(config: readonly ConfigOption[]): ConfigOption[] {
  let changed = false
  const next = config.map((option) => {
    if (option.category !== 'model' || option.type !== 'select' || !option.choices) return option
    const valid = option.choices.filter((choice) => isValidAgyModelId(choice.value))
    if (valid.length === option.choices.length) return option
    changed = true
    return { ...option, choices: valid }
  })
  return changed ? next : [...config]
}

/**
 * 为缺失或持有非法/占位模型值的 Antigravity `model` 选项选取一个可用的回退模型 ID：
 * 1. 若提供了合法的 `preferredModel` 且在当前可选列表中，优先沿用；
 * 2. 若当前值属于已知占位枚举（如 `MODEL_PLACEHOLDER_M532`）且解析出的透明模型 ID 在可选列表中，优先映射至该项；
 * 3. 否则回落至可选列表中的第一个有效模型；若无任何有效可选项则返回 `null`。
 */
export function pickFallbackAgyModel(
  option: Pick<ConfigOption, 'category' | 'type' | 'value' | 'choices'>,
  preferredModel?: unknown,
): string | null {
  if (option.category !== 'model' || option.type !== 'select' || !option.choices?.length) {
    return null
  }
  const validChoices = option.choices.filter((choice) => isValidAgyModelId(choice.value))
  if (validChoices.length === 0) return null

  if (isValidAgyModelId(preferredModel)) {
    const matchedPreferred = validChoices.find(
      (choice) => choice.value === preferredModel || choice.modelId === preferredModel,
    )
    if (matchedPreferred) return matchedPreferred.value
  }

  if (typeof option.value === 'string' && option.value.trim() !== '') {
    const resolved = resolveAgyModelName({ model: option.value.trim() })
    if (isValidAgyModelId(resolved)) {
      const matchedResolved = validChoices.find(
        (choice) => choice.value === resolved || choice.modelId === resolved,
      )
      if (matchedResolved) return matchedResolved.value
    }
  }

  return validChoices[0]!.value
}

/** 返回将指定模型选项值更新为 `value` 后的配置副本。 */
export function withAgyModelValue(
  config: readonly ConfigOption[],
  optionId: string,
  value: string,
): ConfigOption[] {
  return config.map((option) =>
    option.id === optionId && option.type === 'select' ? { ...option, value } : option,
  )
}
