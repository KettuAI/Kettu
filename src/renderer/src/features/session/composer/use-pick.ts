import { useState } from 'react'
import { booleanConfigValue, type ConfigOption } from '@shared/thread'

/** Asks the agent to change an option; resolves to whether it did. */
export type Select = (optionId: string, value: string | boolean) => Promise<boolean>

// How long a pick may stand in for the agent's value when no new value arrives.
const SETTLE_MS = 1500

/**
 * 下拉选项当前显示值：点击后立即乐观展示所选值，待服务端真实值生效、确认挂起、请求失败或超时后再同步。
 * 当 `showPending` 为 true（例如模型选择器）时，服务端预约挂起态 `option.pending.value` 会作为当前展示值持续保留，
 * 避免运行中收到状态更新或排队发送后静默回退为旧模型。
 */
export function useSelectPick(
  option: ConfigOption | undefined,
  onSelect: Select,
  options?: { showPending?: boolean },
): [string | undefined, (value: string) => void] {
  const actual = option === undefined ? undefined : String(option.value)
  const serverPending = option?.pending?.value ?? null
  const showPending = options?.showPending === true
  const [pending, setPending] = useState<string | null>(null)
  const [seenPending, setSeenPending] = useState<string | null>(serverPending)
  if (pending !== null && pending === actual && serverPending === null) setPending(null)
  if (seenPending !== serverPending) {
    setSeenPending(serverPending)
    // 服务端已明确接受为挂起/重启态（或清除挂起回归真实值），清掉本地乐观态，交由服务端权威值驱动展示。
    if (
      pending !== null &&
      (pending === serverPending || (serverPending === null && pending === actual))
    ) {
      setPending(null)
    }
  }
  const serverShown = showPending ? (serverPending ?? actual) : actual
  const shown = pending ?? serverShown
  const pick = (value: string) => {
    // 若存在服务端挂起态，重新点击当前已生效值用于取消挂起，不能被拦截。
    if (!option || (value === shown && serverPending === null)) return
    const clear = () => setPending((p) => (p === value ? null : p))
    // 再次点击已经在挂起中的同一目标值时，短暂同步一次以重置底层组件内部状态，无需重复发请求。
    if (serverPending === value) {
      setPending(value)
      setTimeout(clear, 0)
      return
    }
    const optimistic = value !== serverShown
    if (optimistic) setPending(value)
    void onSelect(option.id, value).then((ok) => {
      if (!optimistic) return
      if (ok) setTimeout(clear, SETTLE_MS)
      else clear()
    })
  }
  return [shown, pick]
}

/**
 * The switches' values in effect, each flip shown at once until the agent's own value lands or
 * `SETTLE_MS` passes.
 */
export function useSwitchPicks(onSelect: Select) {
  const [pending, setPending] = useState<Record<string, boolean>>({})
  const valueOf = (option: ConfigOption): boolean => {
    const actual = booleanConfigValue(option) === true
    return option.id in pending ? pending[option.id]! : actual
  }
  const settle = (id: string, value: boolean) =>
    setPending((p) => {
      if (p[id] !== value) return p
      const rest = { ...p }
      delete rest[id]
      return rest
    })
  const pick = (option: ConfigOption, value: boolean) => {
    setPending((p) => ({ ...p, [option.id]: value }))
    void onSelect(option.id, value).then((ok) => {
      if (ok) setTimeout(() => settle(option.id, value), SETTLE_MS)
      else settle(option.id, value)
    })
  }
  return { valueOf, pick }
}

/**
 * Optimistic picks for select options shown inside the model menu, each choice shown at once
 * until the agent's value lands or `SETTLE_MS` passes.
 */
export function useSelectPicks(onSelect: Select) {
  const [pending, setPending] = useState<Record<string, string>>({})
  const valueOf = (option: ConfigOption): string => {
    const actual = String(option.value)
    const picked = pending[option.id]
    if (picked === undefined) return actual
    // Ignore an optimistic value if switching models replaced the option with incompatible choices.
    if (option.choices && !option.choices.some((c) => c.value === picked)) return actual
    return picked
  }
  const settle = (id: string, value: string) =>
    setPending((p) => {
      if (p[id] !== value) return p
      const rest = { ...p }
      delete rest[id]
      return rest
    })
  const pick = (option: ConfigOption, value: string) => {
    if (value === valueOf(option)) return
    setPending((p) => ({ ...p, [option.id]: value }))
    void onSelect(option.id, value).then((ok) => {
      if (ok) setTimeout(() => settle(option.id, value), SETTLE_MS)
      else settle(option.id, value)
    })
  }
  return { valueOf, pick }
}
