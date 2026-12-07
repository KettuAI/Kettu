// Grok CLI（`grok agent stdio`）的权限模式托管：
// Grok 的 ACP `session/new` / `session/load` / `session/resume` 默认仅返回 `model` 与
// `reasoning_effort`，未暴露权限模式选项，且默认处于每次修改文件/执行命令前均需手动确认的询问态。
// 经在 Grok 1.0.92 / 1.0.98 实测验证：
// 1. 服务端原生支持按会话精确隔离的扩展通知 `_x.ai/yolo_mode_changed`（`yolo_mode` / `auto_mode`），
//    无需重启进程即可即时切换询问、自动分类器与完全访问（always-approve）；
// 2. 服务端原生支持标准 ACP `session/set_mode` 的 `plan` 与 `default` 切换计划模式。
// 本模块将四档权限模式组装为标准 `mode` 配置项，供 Kettu 桌面端、移动端、Bot 与 Workflow 统一驱动。

import { isFullAccessMode } from '@shared/agents'
import type { ConfigOption } from '@shared/thread'
import { t } from '../i18n'

/** Grok 托管权限模式配置项 ID，与其它已分级智能体保持一致。 */
export const GROK_MODE_OPTION = 'mode'
/** 默认询问模式：修改文件与执行命令前询问。 */
export const GROK_DEFAULT_MODE = 'default'
/** Grok 内置 LLM 分类器自动审批模式。 */
export const GROK_AUTO_MODE = 'auto'
/** Grok 原生只读计划模式（经 `session/set_mode("plan")` 切换）。 */
export const GROK_PLAN_MODE = 'plan'
/**
 * Grok 完全访问模式 ID：与 Grok CLI `--permission-mode bypassPermissions` 以及 Kettu
 * `FULL_ACCESS_MODES` / 移动端客户端识别集合对齐，无需额外特例即可跨端识别。
 */
export const GROK_FULL_ACCESS_MODE = 'bypassPermissions'

/** Kettu 为 Grok 提供的权限模式列表，顺序与菜单展示一致。 */
export const GROK_MODES = [
  GROK_DEFAULT_MODE,
  GROK_AUTO_MODE,
  GROK_PLAN_MODE,
  GROK_FULL_ACCESS_MODE,
] as const

export type GrokMode = (typeof GROK_MODES)[number]

/** Grok ACP 按会话切换 yolo_mode / auto_mode 的扩展通知方法名。 */
export const GROK_YOLO_NOTIFY_METHOD = '_x.ai/yolo_mode_changed'

/** Grok leader 重放会话时用于标记初始完全访问的 `_meta` 字段名。 */
export const GROK_DEFAULT_YOLO_META = 'defaultYoloMode'

export interface GrokYoloNotificationParams {
  sessionId: string
  yolo_mode: boolean
  auto_mode: boolean
}

/** 判断字符串是否为 Kettu 托管的 Grok 权限模式值。 */
export function isGrokMode(value: string): value is GrokMode {
  return (GROK_MODES as readonly string[]).includes(value)
}

/**
 * 检查上游 Grok 是否已自行暴露包含完全访问选项的原生 `mode` 配置项。
 * 若未来新版 Grok 在 ACP 响应中原生提供完整权限模式列表，Kettu 直接尊重上游选项不再覆盖。
 */
export function hasNativeGrokFullMode(config: readonly ConfigOption[]): boolean {
  return config.some(
    (option) =>
      option.category === 'mode' &&
      option.type === 'select' &&
      option.choices?.some((choice) => isFullAccessMode(choice.value)) === true,
  )
}

/** 构造展示给界面与各客户端的 Grok 权限模式配置项。 */
export function grokModeOption(current: GrokMode): ConfigOption {
  return {
    id: GROK_MODE_OPTION,
    name: t('grok.option.mode'),
    description: t('grok.option.modeDescription'),
    category: 'mode',
    type: 'select',
    value: current,
    choices: GROK_MODES.map((value) => ({
      value,
      name: t(`grok.mode.${value}.name`),
      description: t(`grok.mode.${value}.description`),
    })),
  }
}

/**
 * 将 Kettu 托管的 Grok 权限模式合并到会话配置列表中。
 * 保留模型、推理强度等其余配置项；是否由上游原生托管由调用方通过 `hasNativeGrokFullMode` 提前判定。
 */
export function withGrokMode(config: readonly ConfigOption[], current: GrokMode): ConfigOption[] {
  const modeOption = grokModeOption(current)
  const index = config.findIndex(
    (option) => option.id === GROK_MODE_OPTION || option.category === 'mode',
  )
  if (index >= 0) {
    return config.map((option, i) => (i === index ? modeOption : option))
  }
  return [modeOption, ...config]
}

/** 根据目标权限模式构造发往 Grok 的 `_x.ai/yolo_mode_changed` 通知载荷。 */
export function grokYoloNotification(
  sessionId: string,
  mode: GrokMode,
): GrokYoloNotificationParams {
  switch (mode) {
    case GROK_FULL_ACCESS_MODE:
      return { sessionId, yolo_mode: true, auto_mode: false }
    case GROK_AUTO_MODE:
      return { sessionId, yolo_mode: false, auto_mode: true }
    case GROK_DEFAULT_MODE:
    case GROK_PLAN_MODE:
      return { sessionId, yolo_mode: false, auto_mode: false }
  }
}
