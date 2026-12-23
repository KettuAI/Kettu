// Settings' list of sections with the theme's template.

import {
  cloneElement,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react'
import { Icon } from '@renderer/components/affect/app-shell'
import type { ActiveComponent, ThemedAction } from '@renderer/features/theme-components/active'
import { leavesOut } from '@renderer/features/theme-components/placed'
import { Themed } from '@renderer/features/theme-components/themed'
import { closeSettings } from '@renderer/stores/view'
import type { SectionDef } from './model'

/** The entry of a section: Kettu says which one is open and what a press does, however it looks. */
const entry = (section: SectionDef, current: boolean, choose: () => void): ThemedAction => ({
  trigger: ({ element, native }) =>
    cloneElement(element as ReactElement<Record<string, unknown>>, {
      'aria-current': current ? 'page' : undefined,
      'data-settings-section': section.id,
      onClick: choose,
      ...(native
        ? {}
        : {
            role: 'button',
            tabIndex: 0,
            onKeyDown: (event: KeyboardEvent) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              choose()
            },
          }),
    }),
})

export function ThemedNav({
  of,
  nav,
  listRef,
  groups,
  current,
  counts,
  phone,
  title,
  search,
  scope,
  onChoose,
  fallback,
}: {
  of: ActiveComponent<'settings.nav'>
  /** The element around it, which names the list. */
  nav: ReactElement
  listRef: Ref<HTMLElement>
  groups: readonly (readonly SectionDef[])[]
  current: SectionDef['id'] | null
  /** How many rows each section has for the search, while there is one. */
  counts: ReadonlyMap<string, number> | null
  phone: boolean
  title: ReactNode
  search: ReactNode
  /** The choice of a computer, which the second group belongs to. */
  scope: ReactNode
  onChoose: (id: SectionDef['id']) => void
  fallback: ReactNode
}) {
  const byId = new Map(groups.flat().map((section) => [section.id as string, section]))
  const needed = { title, search, scope }
  return (
    <Themed
      of={of}
      data={{
        phone,
        searching: counts !== null,
        groups: groups.map((sections, at) => ({
          id: String(at),
          scope: Boolean(scope) && at === 1,
          sections: sections.map((section) => {
            const count = counts?.get(section.id) ?? 0
            const quiet = counts !== null
            return {
              id: section.id,
              title: section.title,
              current: section.id === current,
              dim: quiet && count === 0,
              ...(count > 0 ? { count } : {}),
              ...(!quiet && section.badge ? { badge: section.badge } : {}),
              ...(!quiet && section.mark ? { mark: section.mark } : {}),
              ...(!quiet && (section.badge || section.mark)
                ? { tone: (section.badge ? section.badgeTone : section.markTone) ?? 'attention' }
                : {}),
            }
          }),
        })),
      }}
      actions={{ close: phone ? closeSettings : null }}
      actionOf={(id) => {
        const section = byId.get(id)
        return section && entry(section, id === current, () => onChoose(section.id))
      }}
      parts={needed}
      partOf={(id) => {
        const section = byId.get(id)
        return section && ((size) => <Icon icon={section.icon} size={size ?? 15} />)
      }}
      root={{
        ref: listRef,
        render: nav,
        around: (drawn) => (
          <>
            {drawn}
            {Object.entries(needed).map(
              ([name, part]) =>
                part &&
                leavesOut(of.template, name) && (
                  <div key={name} data-kc-part="">
                    {part}
                  </div>
                ),
            )}
          </>
        ),
      }}
      fallback={fallback}
    />
  )
}
