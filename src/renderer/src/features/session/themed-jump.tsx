import type { ComponentProps, ReactNode } from 'react'
import { MessageScroller } from '@shadcn/react/message-scroller'
import type { ComponentData } from '@shared/theme-components/catalog'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { Themed } from '@renderer/features/theme-components/themed'

/** The button to the thread's end as the theme draws it, there while the end is out of view. */
export function ThemedJump({
  of,
  data,
  dots,
  ...props
}: Omit<ComponentProps<typeof MessageScroller.Button>, 'direction'> & {
  of: ActiveComponent<'thread.latest'>
  data: ComponentData<'thread.latest'>
  dots: ReactNode
}) {
  return (
    <Themed
      of={of}
      data={data}
      parts={{ dots }}
      root={{
        render: (
          <MessageScroller.Button
            {...props}
            direction="end"
            data-slot="message-scroller-button"
            className="kettu-latest-place"
          />
        ),
      }}
      fallback={null}
    />
  )
}
