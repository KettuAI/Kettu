import type {
  ComposerToolControl,
  ComposerToolRow,
} from '@renderer/components/affect/chat-composer'
import type { ActiveComponent, ThemedAction } from '@renderer/features/theme-components/active'
import { press } from '@renderer/features/theme-components/press'
import { Themed } from '@renderer/features/theme-components/themed'

const opensMenu = (control: ComposerToolControl, popup: 'menu' | 'listbox'): ThemedAction =>
  press({
    label: control.label,
    disabled: control.disabled !== undefined,
    onPress: control.onToggle,
    more: {
      ref: control.ref as never,
      title: control.disabled,
      'aria-haspopup': popup,
      'aria-expanded': control.open,
      'data-popup-open': control.open ? '' : undefined,
      onKeyDown: control.onKeyDown,
    },
  })

/** The composer's row of controls as the theme draws it. */
export function ThemedTools({
  of,
  running = false,
  controls: { add, mode, start, extra, model, send, row },
}: {
  of: ActiveComponent<'composer.tools'>
  running?: boolean
  controls: ComposerToolRow
}) {
  return (
    <Themed
      of={of}
      data={{
        ...(mode
          ? {
              permission: {
                id: mode.id,
                name: mode.label,
                full: mode.tone === 'alert',
                open: mode.open,
              },
            }
          : {}),
        adding: add?.open ?? false,
        canAdd: add !== null && add.disabled === undefined,
        running,
      }}
      actions={{
        add: add && opensMenu(add, 'menu'),
        permission: mode && opensMenu(mode, 'listbox'),
      }}
      parts={{ permission: mode?.icon, options: start, more: extra, model, send }}
      fallback={row}
    />
  )
}
