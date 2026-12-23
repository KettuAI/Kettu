import type { KeyboardEvent, ReactNode } from 'react'
import type { AccountPlan } from '@shared/account'
import { isPaidPlan } from '@shared/account-usage'
import type { LimitLevel } from '@shared/plan-limits'
import type { ProfileMenuItem } from '@renderer/components/affect/profile-menu'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { press } from '@renderer/features/theme-components/press'
import { Themed } from '@renderer/features/theme-components/themed'
import { activeElementInRoot } from '@renderer/lib/affect-popover'

/** An entry of the account menu, with its amount as words for a template. */
export type AccountEntry = ProfileMenuItem & {
  /** How much of it is used; null until that is read. */
  amount?: { used: string; limit?: string; level?: LimitLevel } | null
}

const LEVEL = { ok: undefined, warn: 'high', bad: 'full' } as const

/** The arrow keys walk the entries, and Home and End go to the first and the last. */
function walk(event: KeyboardEvent<HTMLElement>): void {
  const menu = event.currentTarget
  const entries = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter(
    (entry) => entry.checkVisibility?.() ?? true,
  )
  const at = entries.indexOf(activeElementInRoot(menu) as HTMLElement)
  const last = entries.length - 1
  const next =
    event.key === 'ArrowDown'
      ? at === last
        ? 0
        : at + 1
      : event.key === 'ArrowUp'
        ? at <= 0
          ? last
          : at - 1
        : event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? last
            : null
  if (next === null) return
  event.preventDefault()
  entries[next]?.focus()
}

/** The account menu with the theme's template. */
export function ThemedAccountMenu({
  of,
  label,
  name,
  line,
  state,
  plan,
  groups,
  picture,
  profile,
  fallback,
}: {
  of: ActiveComponent<'menu.account'>
  label: string
  name: string
  line: string
  state: string
  plan: AccountPlan | null
  groups: readonly (readonly AccountEntry[])[]
  picture: ReactNode
  profile: { label: string; onPress: () => void } | undefined
  fallback: ReactNode
}) {
  const byId = new Map(groups.flat().map((entry) => [entry.id, entry]))
  return (
    <Themed
      of={of}
      data={{
        name,
        line,
        state,
        ...(plan ? { plan: plan.name } : {}),
        paid: plan !== null && isPaidPlan(plan),
        groups: groups
          .filter((entries) => entries.length > 0)
          .map((entries, at) => {
            const note = entries.find((entry) => entry.heading)?.label
            return {
              id: String(at),
              ...(note ? { note } : {}),
              entries: entries
                .filter((entry) => !entry.heading)
                .map((entry) => {
                  const level = entry.amount?.level && LEVEL[entry.amount.level]
                  return {
                    id: entry.id,
                    label: entry.label,
                    ...(entry.button ? { look: entry.button } : {}),
                    ...(entry.note ? { detail: entry.note } : {}),
                    ...(entry.shortcut ? { shortcut: entry.shortcut } : {}),
                    ...(entry.amount ? { used: entry.amount.used } : {}),
                    ...(entry.amount?.limit ? { limit: entry.amount.limit } : {}),
                    ...(level ? { level } : {}),
                    unread: entry.amount === null,
                  }
                }),
            }
          }),
      }}
      actions={{ profile: profile && press({ ...profile, more: { role: 'menuitem' } }) }}
      actionOf={(id) => {
        const entry = byId.get(id)
        return (
          entry?.onSelect &&
          press({
            label: entry.ariaLabel ?? entry.label,
            onPress: entry.onSelect,
            more: { role: 'menuitem' },
          })
        )
      }}
      parts={{ picture: <span className="kettu-account-picture">{picture}</span> }}
      partOf={(id) => byId.get(id)?.icon}
      root={{ role: 'menu', 'aria-label': label, onKeyDown: walk }}
      fallback={fallback}
    />
  )
}
