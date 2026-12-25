// agy 的模式托管与完全访问（`--dangerously-skip-permissions`）：
// 1. 完全访问通过会话路由器带参数重启进程实现，底层 agy 保持 default；
// 2. Auto 模式同样由 Kettu 托管：底层 agy 保持 default，使所有文件修改、命令执行与 MCP 调用
//    均经过 Kettu 的风险引擎（agy-auto-policy），既消除高频误拦，又能真正拦截工作区内删核心文件与改 .env。

import { ANTIGRAVITY_FULL_ACCESS } from '@shared/agents'
import { isConfigValue, type ConfigOption, type PendingConfig } from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import type { SessionTarget } from '../connection'
import { t } from '../i18n'
import { addEntry, type MapperOutput } from '../session-updates'
import { compareVersions } from '../versions'
import { currentMode, MODE_OPTION } from './agy-plan'
import { isValidAgyModelId } from './agy-model'

export const FULL_ACCESS = ANTIGRAVITY_FULL_ACCESS
export const FULL_ACCESS_VERSION = '1.5.9'
/** Kettu 托管 Auto 模式的对外模式值。 */
export const AUTO_MODE = 'auto'
/** 托管 Auto 与完全访问时 agy 底层保持的模式：确保 Plan 模式不会继续只做计划，且 Auto 下每次操作均发给 Kettu 评估。 */
export const HELD_MODE = 'default'
/**
 * Where the session router names the flag `agy acp --help` lists in `initialize`'s answer, and
 * where a request asks it to start the session's process with it (`SESSION_FLAG_META` there).
 */
export const SESSION_FLAG_META = 'sh.kettu/session-flag'
/** Set in `initialize._meta` when the router's `--help` probe failed transiently and will retry. */
export const SESSION_FLAG_PENDING_META = 'sh.kettu/session-flag-pending'
/** Notification the session router sends once a deferred `--help` probe completes cleanly. */
export const ROUTER_CAPABILITIES_NOTIFICATION = '_kettu/router_capabilities'

/**
 * Whether agy offers full access: a version it was checked on, behind a router that either found
 * the flag in `--help` or reported a transient `--help` timeout (so later probes can verify it
 * instead of locking full access off for the entire connection).
 */
export function offersFullAccess(version: string | null, meta: unknown): boolean {
  if (version === null || compareVersions(version, FULL_ACCESS_VERSION) < 0) return false
  const record = meta as Record<string, unknown> | null | undefined
  const flag = record?.[SESSION_FLAG_META] ?? record?.[SESSION_FLAG_PENDING_META]
  return typeof flag === 'string' && flag !== ''
}

export interface AgyModeOptions {
  /** 当前是否处于完全访问（`--dangerously-skip-permissions`）。 */
  full: boolean
  /** 当前是否处于 Kettu 托管的 Auto 模式（底层 agy 运行在 default）。 */
  managedAuto?: boolean
  /** 是否在模式菜单末尾附加完全访问选项。 */
  includeFull?: boolean
  /** 挂起的模式切换状态（等待回合/后台命令结束或重启中）。 */
  pending?: PendingConfig | null
}

type AgyModeKey = 'default' | 'acceptEdits' | 'auto' | 'plan' | 'fullAccess'

const AGY_MODE_KEYS: Readonly<Record<string, AgyModeKey>> = {
  default: 'default',
  'accept-edits': 'acceptEdits',
  acceptEdits: 'acceptEdits',
  [AUTO_MODE]: 'auto',
  plan: 'plan',
  [FULL_ACCESS]: 'fullAccess',
  'full-access': 'fullAccess',
}

function localizeModeChoice(
  choice: NonNullable<ConfigOption['choices']>[number],
): NonNullable<ConfigOption['choices']>[number] {
  const key = Object.hasOwn(AGY_MODE_KEYS, choice.value) ? AGY_MODE_KEYS[choice.value] : undefined
  if (!key) return choice
  return {
    ...choice,
    name: t(`antigravity.mode.${key}.name`),
    description: t(`antigravity.mode.${key}.description`),
  }
}

/**
 * Formats agy's config options for the UI according to the current managed mode state:
 * - localizes known mode choices using `antigravity.mode.*` host translations;
 * - inserts Kettu-managed Auto when agy omits it, and appends Full access when supported;
 * - overrides the reported value when Full access or managed Auto is active;
 * - attaches or clears any pending mode switch state.
 */
export function withAgyModes(
  config: readonly ConfigOption[],
  state: AgyModeOptions,
): ConfigOption[] {
  const { full, managedAuto = false, includeFull = true, pending = null } = state
  return config.map((option) => {
    if (option.id !== MODE_OPTION || option.type !== 'select') return option
    const choices = (option.choices ?? [])
      .filter((choice) => choice.value !== FULL_ACCESS)
      .map(localizeModeChoice)
    // Add Kettu-managed Auto when agy omits it (e.g. enterprise accounts or no terminal sandbox).
    if (!choices.some((choice) => choice.value === AUTO_MODE)) {
      const insertAt = choices.findIndex((choice) => choice.value === 'plan')
      const autoChoice = {
        value: AUTO_MODE,
        name: t('antigravity.mode.auto.name'),
        description: t('antigravity.mode.auto.description'),
      }
      if (insertAt >= 0) choices.splice(insertAt, 0, autoChoice)
      else choices.push(autoChoice)
    }
    if (includeFull) {
      choices.push({
        value: FULL_ACCESS,
        name: t('antigravity.mode.fullAccess.name'),
        description: t('antigravity.mode.fullAccess.description'),
      })
    }
    const overrideValue = full ? FULL_ACCESS : managedAuto ? AUTO_MODE : undefined
    const next: ConfigOption = {
      ...option,
      choices,
      ...(overrideValue !== undefined ? { value: overrideValue } : {}),
    }
    if (pending) next.pending = pending
    else delete next.pending
    return next
  })
}

/** 构造带完全访问选项的配置列表，并同步附加或清除挂起切换状态（兼容旧调用签名）。 */
export function withFullAccess(
  config: readonly ConfigOption[],
  full: boolean,
  pending: PendingConfig | null = null,
): ConfigOption[] {
  return withAgyModes(config, { full, includeFull: true, pending })
}

const RESTORE_ORDER: readonly ConfigOption['category'][] = [
  'model',
  'model_config',
  'thought_level',
  'other',
]

/**
 * The session's values to set again on a new process, in order: the model first, then model
 * config and thought level (whose choices follow the model), then the rest; never the mode,
 * which the switch sets itself.
 */
export function restoreOrder(before: readonly ConfigOption[]): ConfigOption[] {
  const rank = (option: ConfigOption): number => {
    const index = RESTORE_ORDER.indexOf(option.category)
    return index >= 0 ? index : RESTORE_ORDER.length
  }
  return before.filter((option) => option.id !== MODE_OPTION).toSorted((a, b) => rank(a) - rank(b))
}

/** Whether `config` lacks `option`'s value and offers it. */
export function lacks(config: readonly ConfigOption[], option: ConfigOption): boolean {
  const now = config.find((candidate) => candidate.id === option.id)
  return !!now && now.value !== option.value && isConfigValue(now, option.value)
}

/**
 * Whether `option` should be re-applied after an Antigravity `session/resume`: either `config`
 * lists it at a different value (`lacks`), or `session/resume` omitted the option altogether and
 * we should still attempt to restore the previously selected value.
 */
export function needsRestore(config: readonly ConfigOption[], option: ConfigOption): boolean {
  if (option.category === 'model' && !isValidAgyModelId(option.value)) return false
  const now = config.find((candidate) => candidate.id === option.id)
  if (!now) return true
  return now.value !== option.value && isConfigValue(now, option.value)
}

/**
 * Merges `next` over `previous`, preserving previously known options that `next` omitted.
 * Matching options are replaced in place to keep their order, and new options are appended.
 */
export function mergePreservedConfig(
  previous: readonly ConfigOption[],
  next: readonly ConfigOption[],
): ConfigOption[] {
  if (previous.length === 0) return [...next]
  if (next.length === 0) return [...previous]
  const byId = new Map<string, ConfigOption>()
  for (const option of next) byId.set(option.id, option)
  const merged: ConfigOption[] = []
  const seen = new Set<string>()
  for (const option of previous) {
    merged.push(byId.get(option.id) ?? option)
    seen.add(option.id)
  }
  for (const option of next) {
    if (!seen.has(option.id)) merged.push(option)
  }
  return merged
}

/** Resolves the localized display name for an Antigravity permission mode value. */
export function agyModeDisplayName(config: readonly ConfigOption[], value: string | null): string {
  if (value !== null) {
    const modeOption = config.find((option) => option.id === MODE_OPTION)
    const choice = modeOption?.choices?.find((item) => item.value === value)
    if (choice?.name) return choice.name
    const key = Object.hasOwn(AGY_MODE_KEYS, value) ? AGY_MODE_KEYS[value] : undefined
    if (key) return t(`antigravity.mode.${key}.name`)
    return value
  }
  return t('antigravity.mode.default.name')
}

/** Builds the warning notice shown when an aborted turn clears a pending mode switch due to background work. */
export function agyPendingSwitchCancelledNotice(
  config: readonly ConfigOption[],
  targetMode: string,
): { title: string; description: string; currentModeId: string | null } {
  const currentModeId = currentMode(config)
  return {
    title: t('antigravity.fullAccess.switchCancelledTitle', {
      target: agyModeDisplayName(config, targetMode),
    }),
    description: t('antigravity.fullAccess.switchCancelledDescription', {
      current: agyModeDisplayName(config, currentModeId),
    }),
    currentModeId,
  }
}

type AgyLog = (level: 'info' | 'warn' | 'error', message: string) => void

/** Appends a host-generated notice entry (and optional config update) to an agy session thread. */
export function applyAgyNotice(
  target: SessionTarget | undefined,
  notice: { severity: 'warning' | 'error'; title: string; description?: string },
  options: { config?: ConfigOption[]; afterAgent?: boolean } = {},
): void {
  if (!target) return
  const ctx = target.context()
  const out: MapperOutput = {
    patches: options.config ? [{ op: 'session.update', changes: { config: options.config } }] : [],
    effects: [],
  }
  addEntry(ctx, out, {
    kind: 'notice',
    id: ctx.nextId(),
    severity: notice.severity,
    title: notice.title,
    ...(notice.description ? { description: notice.description } : {}),
    ...(options.afterAgent !== false ? { after: agentEntryBefore(ctx.thread) } : {}),
  })
  target.apply(out)
}

/** Logs a warning and appends a thread notice when an aborted turn clears a pending mode switch. */
export function reportAgyPendingSwitchCancelled(
  target: SessionTarget | undefined,
  config: ConfigOption[],
  sessionId: string,
  targetMode: string,
  log: AgyLog,
): void {
  const cancelled = agyPendingSwitchCancelledNotice(config, targetMode)
  log(
    'warn',
    `Cleared pending agy mode switch to ${targetMode} for ${sessionId} after aborted turn while background work is still running (still in ${cancelled.currentModeId ?? 'unknown'})`,
  )
  applyAgyNotice(
    target,
    { severity: 'warning', title: cancelled.title, description: cancelled.description },
    { config },
  )
}

/** Logs a warning and appends an error notice when a deferred full-access restart fails. */
export function reportAgySwitchFailed(
  target: SessionTarget | undefined,
  config: ConfigOption[],
  sessionId: string,
  targetMode: string,
  full: boolean,
  error: unknown,
  log: AgyLog,
): void {
  const message = error instanceof Error ? error.message : String(error)
  log('warn', `Could not switch agy session ${sessionId} to ${targetMode}: ${message}`)
  applyAgyNotice(
    target,
    {
      severity: 'error',
      title: t(full ? 'antigravity.fullAccess.enterFailed' : 'antigravity.fullAccess.leaveFailed'),
      description: message,
    },
    { config },
  )
}

/** 标记 Antigravity 权限重启与回滚均失败、底层会话进程已在路由器中失联的错误数据键。 */
export const AGY_PROCESS_LOST_KEY = 'agyProcessLost'

/** 判断错误是否表明 Antigravity 会话重启回滚失败且底层会话子进程已退出。 */
export function isAgyProcessLostError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('data' in error)) return false
  const data = (error as { data?: unknown }).data
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as Record<string, unknown>)[AGY_PROCESS_LOST_KEY] === true
  )
}
