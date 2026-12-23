import { cloneElement, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import type { ComponentData } from '@shared/theme-components/catalog'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { press, type Press } from '@renderer/features/theme-components/press'
import { Themed } from '@renderer/features/theme-components/themed'

/** A queued message as the theme draws it, where Kettu's own card stands in the stack. */
export function ThemedQueueCard({
  of,
  card,
  data,
  report,
  send,
  edit,
  remove,
  resume,
}: {
  of: ActiveComponent<'composer.queue'>
  /** Kettu's card, whose place in the stack this one takes. */
  card: ReactElement<{ className?: string; style: CSSProperties }>
  data: ComponentData<'composer.queue'>
  report: ReactNode
  send: Press | null
  edit: Press | null
  remove: Press
  resume: Press | null
}) {
  return (
    <Themed
      of={of}
      data={data}
      actions={{
        send: send && press(send),
        edit: edit && press(edit),
        remove: press(remove),
        resume: resume && press(resume),
      }}
      parts={{ report }}
      root={{
        render: cloneElement(card, {
          className: 'kettu-queue-place',
          // Its corners are the theme's.
          style: { ...card.props.style, borderRadius: undefined },
        }),
      }}
      fallback={card}
    />
  )
}
