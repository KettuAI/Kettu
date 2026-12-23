// 项目级自定义一键脚本的数据结构、安全校验与容错解析逻辑，跨进程与各端共享。

import { randomId } from './random-id'
import { replyCommandProblem, type ReplyCommandProblem } from './terminal-agent'

/** 单个项目允许配置的最大自定义脚本数量。 */
export const MAX_PROJECT_SCRIPTS = 32
/** 脚本稳定标识的最大长度。 */
export const PROJECT_SCRIPT_ID_MAX = 64
/** 脚本显示名称的最大长度。 */
export const PROJECT_SCRIPT_NAME_MAX = 80
/** 脚本 Shell 命令的最大长度。 */
export const PROJECT_SCRIPT_COMMAND_MAX = 4_096

/** 脚本可选图标标识白名单。 */
export const PROJECT_SCRIPT_ICONS = [
  'play',
  'terminal',
  'hammer',
  'test',
  'rocket',
  'wrench',
  'bug',
  'spark',
] as const

export type ProjectScriptIcon = (typeof PROJECT_SCRIPT_ICONS)[number]

/** 项目级自定义一键脚本定义，持久化于项目的 `projects.json` 记录中。 */
export interface ProjectScript {
  /** 项目内稳定唯一 ID（仅允许字母、数字、下划线与短横线）。 */
  id: string
  /** 展示给用户的脚本名称（单行、非空、无控制字符）。 */
  name: string
  /** 在内置终端中运行的 Shell 命令（支持单行或多行，禁止不可见欺骗字符与控制字符）。 */
  command: string
  /** 可选脚本图标标识。 */
  icon?: ProjectScriptIcon
}

export const PROJECT_SCRIPT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

const SCRIPT_ICON_SET = new Set<string>(PROJECT_SCRIPT_ICONS)
/* eslint-disable no-control-regex */
// 脚本名称严禁出现任何控制字符或换行。
const NAME_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/
// 禁止零宽字符、软连字符与双向控制字符，避免界面展示名称与真实文本不一致。
const INVISIBLE_CHAR_RE = /[\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/
/* eslint-enable no-control-regex */

export function isProjectScriptIcon(value: unknown): value is ProjectScriptIcon {
  return typeof value === 'string' && SCRIPT_ICON_SET.has(value)
}

export type ProjectScriptCommandProblem = ReplyCommandProblem

/** 校验脚本 Shell 命令是否安全可执行，返回具体错误类型或 null（合法）。 */
export function projectScriptCommandProblem(command: string): ProjectScriptCommandProblem | null {
  if (command.length > PROJECT_SCRIPT_COMMAND_MAX) return 'too_long'
  return replyCommandProblem(command)
}

export type ProjectScriptValidation =
  { ok: true; script: ProjectScript } | { ok: false; reason: string }

/** 严格校验来自 IPC 或远端请求的单条项目脚本载荷。 */
export function validateProjectScript(value: unknown, label = 'script'): ProjectScriptValidation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: `${label} must be an object` }
  }
  const record = value as Record<string, unknown>

  const { id, name, command, icon } = record
  if (typeof id !== 'string' || !PROJECT_SCRIPT_ID_RE.test(id)) {
    return {
      ok: false,
      reason: `${label}.id must be 1 to ${PROJECT_SCRIPT_ID_MAX} URL-safe identifier characters`,
    }
  }

  if (typeof name !== 'string') {
    return { ok: false, reason: `${label}.name must be a string` }
  }
  const trimmedName = name.trim()
  if (trimmedName.length === 0 || trimmedName.length > PROJECT_SCRIPT_NAME_MAX) {
    return {
      ok: false,
      reason: `${label}.name must be 1 to ${PROJECT_SCRIPT_NAME_MAX} characters`,
    }
  }
  if (NAME_CONTROL_RE.test(trimmedName) || INVISIBLE_CHAR_RE.test(trimmedName)) {
    return {
      ok: false,
      reason: `${label}.name must be one line without control or invisible characters`,
    }
  }

  if (typeof command !== 'string') {
    return { ok: false, reason: `${label}.command must be a string` }
  }
  const normalizedCommand = command.replace(/\r\n/g, '\n').trim()
  const commandProblem = projectScriptCommandProblem(normalizedCommand)
  if (commandProblem !== null) {
    return {
      ok: false,
      reason: `${label}.command is invalid (${commandProblem})`,
    }
  }

  let normalizedIcon: ProjectScriptIcon | undefined
  if (icon !== undefined && icon !== null) {
    if (!isProjectScriptIcon(icon)) {
      return { ok: false, reason: `${label}.icon must be a supported script icon` }
    }
    normalizedIcon = icon
  }

  return {
    ok: true,
    script: {
      id,
      name: trimmedName,
      command: normalizedCommand,
      ...(normalizedIcon ? { icon: normalizedIcon } : {}),
    },
  }
}

export type ProjectScriptsValidation =
  { ok: true; scripts: ProjectScript[] } | { ok: false; reason: string }

/** 严格校验来自 RPC 的项目脚本列表，限制数量上限并禁止重复 ID。 */
export function validateProjectScripts(value: unknown): ProjectScriptsValidation {
  if (!Array.isArray(value)) {
    return { ok: false, reason: 'scripts must be a list' }
  }
  if (value.length > MAX_PROJECT_SCRIPTS) {
    return { ok: false, reason: `scripts holds more than ${MAX_PROJECT_SCRIPTS}` }
  }
  const seen = new Set<string>()
  const scripts: ProjectScript[] = []
  for (let index = 0; index < value.length; index++) {
    const checked = validateProjectScript(value[index], `scripts[${index}]`)
    if (!checked.ok) return checked
    if (seen.has(checked.script.id)) {
      return { ok: false, reason: `scripts[${index}].id "${checked.script.id}" is duplicated` }
    }
    seen.add(checked.script.id)
    scripts.push(checked.script)
  }
  return { ok: true, scripts }
}

/**
 * 用于加载持久化 `projects.json` 时的容错解析器：丢弃损坏项或重复 ID，不拖垮整份文件读取。
 */
export function parseProjectScripts(value: unknown): ProjectScript[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const scripts: ProjectScript[] = []
  for (const item of value) {
    if (scripts.length >= MAX_PROJECT_SCRIPTS) break
    const checked = validateProjectScript(item)
    if (!checked.ok) continue
    if (seen.has(checked.script.id)) continue
    seen.add(checked.script.id)
    scripts.push(checked.script)
  }
  return scripts
}

/** 生成符合 `PROJECT_SCRIPT_ID_RE` 约束的新脚本唯一标识。 */
export function createProjectScriptId(): string {
  return `script_${randomId().replace(/-/g, '').slice(0, 12)}`
}
