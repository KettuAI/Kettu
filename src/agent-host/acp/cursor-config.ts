// Cursor CLI（`cursor-agent acp`）参数化模型与思考强度适配：
// Cursor 在 `initialize` 时仅当客户端声明 `clientCapabilities._meta.parameterizedModelPicker: true`
// 才会从扁平的 `variants` 列表切换为 `parameterized` 模式，返回独立的基础模型、思考强度（`thought_level`）
// 以及上下文/快速模式（`model_config`）参数。
// 同时 Cursor 会把布尔参数（如 `fast`、部分模型的 `thinking` 开关）编码为 `false`/`true` 两个字符串选项的
// `select`，且 ACP v1 `session/set_config_option` 仅接受字符串值；本模块负责将其规范化为 Kettu
// 原生开关并在下发前还原为线上的字符串值，同时保证多 `thought_level` 场景下唯一保留真正的思考强度档位。

import type { ConfigOption } from '@shared/thread'
import { stripAnsi } from '../exit-reason'

/** Cursor ACP 客户端能力 `_meta` 标记：开启参数化模型选择器并下发独立 `thought_level` / `model_config`。 */
export const CURSOR_PARAMETERIZED_MODEL_PICKER_META = 'parameterizedModelPicker'

/** 记录被转为布尔开关的 Cursor 字符串下拉选项，供 `session/set_config_option` 还原原始字符串值。 */
export interface CursorBooleanSelectEncoding {
  trueValue: string
  falseValue: string
}

const PREFERRED_THOUGHT_LEVEL_IDS: ReadonlySet<string> = new Set([
  'effort',
  'thought_level',
  'reasoning_effort',
  'reasoning',
])

/** 检测 Cursor 将布尔参数编码成的双项字符串下拉（如 `false`/`true` -> `Off`/`On`）。 */
function readStringBooleanSelect(option: ConfigOption): CursorBooleanSelectEncoding | null {
  if (option.type !== 'select' || option.choices?.length !== 2) return null
  if (typeof option.value !== 'string') return null
  let trueValue: string | null = null
  let falseValue: string | null = null
  for (const choice of option.choices) {
    const normalized = choice.value.trim().toLowerCase()
    if (normalized === 'true') trueValue = choice.value
    else if (normalized === 'false') falseValue = choice.value
    else return null
  }
  if (trueValue === null || falseValue === null) return null
  const current = option.value.trim().toLowerCase()
  if (current !== 'true' && current !== 'false') return null
  return { trueValue, falseValue }
}

function toBooleanOption(
  option: ConfigOption,
  category: ConfigOption['category'] = option.category,
): ConfigOption {
  return {
    id: option.id,
    name: option.name,
    ...(option.description ? { description: option.description } : {}),
    category,
    type: 'boolean',
    value: typeof option.value === 'string' && option.value.trim().toLowerCase() === 'true',
  }
}

/**
 * 多个 `thought_level` 选项共存时（例如某模型同时暴露布尔 `thinking` 与多档 `effort`），
 * 选出唯一的主思考强度档位：优先非布尔多档位，再优先标准推理强度 ID。
 */
function pickPrimaryThoughtLevelId(thoughtLevels: readonly ConfigOption[]): string | null {
  if (thoughtLevels.length <= 1) return thoughtLevels[0]?.id ?? null
  const nonBoolean = thoughtLevels.filter((option) => readStringBooleanSelect(option) === null)
  const pool = nonBoolean.length > 0 ? nonBoolean : thoughtLevels
  const preferred = pool.find((option) =>
    PREFERRED_THOUGHT_LEVEL_IDS.has(option.id.trim().toLowerCase()),
  )
  return (preferred ?? pool[0])?.id ?? null
}

/**
 * 规范化 Cursor ACP 返回的 `configOptions`：
 * 1. `model_config` 中的 `false`/`true` 字符串下拉（如 `fast`）转为原生 `boolean` 开关，并登记线上编码；
 * 2. 若同一模型返回多个 `thought_level`（如布尔 `thinking` + 多档 `effort`），仅保留主思考强度档位为
 *    `thought_level`，其余降级为 `model_config`（若为 `false`/`true` 则同步转为 `boolean` 开关），
 *    避免被 Kettu 各端唯一 `thought_level` 查找逻辑遮蔽或丢弃。
 */
export function normalizeCursorConfig(
  config: readonly ConfigOption[],
  booleanSelects?: Map<string, CursorBooleanSelectEncoding>,
): ConfigOption[] {
  const thoughtLevels = config.filter(
    (option) => option.category === 'thought_level' && option.type === 'select',
  )
  const primaryThoughtLevelId =
    thoughtLevels.length > 1 ? pickPrimaryThoughtLevelId(thoughtLevels) : null

  return config.map((option) => {
    const encoding = readStringBooleanSelect(option)
    if (option.category === 'model_config' && encoding !== null) {
      booleanSelects?.set(option.id, encoding)
      return toBooleanOption(option, 'model_config')
    }
    if (
      primaryThoughtLevelId !== null &&
      option.category === 'thought_level' &&
      option.type === 'select' &&
      option.id !== primaryThoughtLevelId
    ) {
      if (encoding !== null) {
        booleanSelects?.set(option.id, encoding)
        return toBooleanOption(option, 'model_config')
      }
      return { ...option, category: 'model_config' }
    }
    return option
  })
}

/**
 * 将发往 Cursor 的配置值还原为线上格式：
 * - 被规范化为 `boolean` 的字符串下拉选项还原为对应的 `"true"` / `"false"`；
 * - ACP v1 下 `fallbackString` 为 `true`，即便在尚未缓存选项前收到布尔值也会安全转为字符串，
 *   避免触发 Cursor v1 字符串校验报错。
 */
export function encodeCursorConfigValue(
  optionId: string,
  value: string | boolean,
  booleanSelects?: ReadonlyMap<string, CursorBooleanSelectEncoding>,
  options: { fallbackString?: boolean } = {},
): string | boolean {
  if (typeof value !== 'boolean') return value
  const encoding = booleanSelects?.get(optionId)
  if (encoding) return value ? encoding.trueValue : encoding.falseValue
  if (options.fallbackString) return value ? 'true' : 'false'
  return value
}

/** A model entry parsed from `cursor-agent --list-models`. */
export interface CursorCliModel {
  id: string
  name: string
  current: boolean
  default: boolean
}

const CURSOR_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/
const CURSOR_TRAILING_PARENS = /\s*\(([^()]+)\)\s*$/

/**
 * Parses `cursor-agent --list-models` stdout (`<id> - <name> [(current|default)]`), stripping
 * ANSI escape codes, terminal spinner `\r` rewrites, and non-model header/tip lines.
 */
export function parseCursorModelList(stdout: string): CursorCliModel[] {
  const cleaned = stripAnsi(stdout).replace(/\r\n/g, '\n')
  const byId = new Map<string, CursorCliModel>()

  for (const rawLine of cleaned.split('\n')) {
    const line = (
      rawLine.includes('\r') ? rawLine.slice(rawLine.lastIndexOf('\r') + 1) : rawLine
    ).trim()
    if (!line) continue
    const sep = line.indexOf(' - ')
    if (sep <= 0) continue
    const id = line.slice(0, sep).trim()
    if (!CURSOR_MODEL_ID.test(id)) continue

    let rest = line.slice(sep + 3).trim()
    let current = false
    let isDefault = false
    while (true) {
      const match = CURSOR_TRAILING_PARENS.exec(rest)
      if (!match) break
      const tags = match[1]!
        .split(',')
        .map((part) => part.trim().toLowerCase())
        .filter(Boolean)
      if (tags.length === 0 || !tags.every((tag) => tag === 'current' || tag === 'default')) {
        break
      }
      if (tags.includes('current')) current = true
      if (tags.includes('default')) isDefault = true
      rest = rest.slice(0, match.index).trim()
    }

    const name = rest || id
    const existing = byId.get(id)
    if (existing) {
      existing.current ||= current
      existing.default ||= isDefault
      if (existing.name === existing.id && name !== id) existing.name = name
    } else {
      byId.set(id, { id, name, current, default: isDefault })
    }
  }

  return [...byId.values()]
}

/** Builds Kettu's cached `model` select option from `cursor-agent --list-models` output. */
export function cursorModelsConfigOption(models: readonly CursorCliModel[]): ConfigOption | null {
  if (models.length === 0) return null
  const value =
    models.find((m) => m.current)?.id ?? models.find((m) => m.default)?.id ?? models[0]!.id
  return {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value,
    choices: models.map((m) => ({ value: m.id, name: m.name })),
  }
}
