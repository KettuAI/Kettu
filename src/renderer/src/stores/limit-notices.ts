// The plan limit notices already shown on this device, so each is shown once per period.

import { create } from 'zustand'
import {
  currentLimitNotices,
  withLimitNotice,
  withMutedLimit,
  withoutResetLimits,
  type LimitNoticeRef,
  type ShownLimitNotices,
} from '@shared/limit-notice-memory'
import type { PlanLimit } from '@shared/agent-host'
import { readJson, writeJson } from '@renderer/lib/storage'

const SHOWN_LIMIT_NOTICES_KEY = 'shown-limit-notices'

// Read again before each change, since another window may have shown a notice meanwhile.
const read = (): ShownLimitNotices =>
  currentLimitNotices(readJson<unknown>(SHOWN_LIMIT_NOTICES_KEY, {}), Date.now())

export const useLimitNoticesStore = create<{ shown: ShownLimitNotices }>()(() => ({
  shown: read(),
}))

function change(next: (shown: ShownLimitNotices) => ShownLimitNotices): void {
  const before = read()
  const after = next(before)
  if (after !== before) writeJson(SHOWN_LIMIT_NOTICES_KEY, after)
  useLimitNoticesStore.setState({ shown: after })
}

export const limitNoticeShown = (ref: LimitNoticeRef): void =>
  change((shown) => withLimitNotice(shown, ref, Date.now()))

export const muteLimitNotice = (ref: LimitNoticeRef): void =>
  change((shown) => withMutedLimit(shown, ref, Date.now()))

/** Forgets the notices of the account's windows that have room again. */
export function limitsRead(account: string, limits: readonly PlanLimit[]): void {
  const { shown } = useLimitNoticesStore.getState()
  if (withoutResetLimits(shown, account, limits) === shown) return
  change((current) => withoutResetLimits(current, account, limits))
}
