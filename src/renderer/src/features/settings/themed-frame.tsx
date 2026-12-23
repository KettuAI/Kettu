// The window of Settings with the theme's template. Kettu keeps the dialog around it: what closes
// it, its focus and its motion.

import type { ReactNode } from 'react'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { leavesOut } from '@renderer/features/theme-components/placed'
import { press } from '@renderer/features/theme-components/press'
import { Themed } from '@renderer/features/theme-components/themed'
import { closeSettings } from '@renderer/stores/view'

export function ThemedFrame({
  of,
  phone,
  view,
  nav,
  page,
  close,
  closeLabel,
  fallback,
}: {
  of: ActiveComponent<'settings.frame'>
  phone: boolean
  view: 'list' | 'results' | 'page'
  nav: ReactNode
  page: ReactNode
  close: ReactNode
  closeLabel: string
  fallback: ReactNode
}) {
  const needed = { nav, page }
  return (
    <Themed
      of={of}
      data={{ phone, view }}
      actions={{ close: phone ? null : press({ label: closeLabel, onPress: closeSettings }) }}
      parts={{ ...needed, close: phone ? null : close }}
      root={{
        'data-phone-view': phone ? view : undefined,
        around: (drawn) => (
          <>
            {drawn}
            {Object.entries(needed).map(
              ([name, part]) =>
                leavesOut(of.template, name) && (
                  <div key={name} data-kc-part="" className="contents">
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
