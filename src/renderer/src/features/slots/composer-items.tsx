import { useTranslation } from 'react-i18next'
import type { ComposerAddSection } from '@renderer/components/affect/chat-composer'
import { Glyph } from '@renderer/features/shell/glyph'
import { draftPlace, type DraftBox } from './draft-place'
import { useSlotActions } from './slot-actions'

/** The section plugins add to the plus menu, and what a pick of one of its rows runs. */
export function useComposerItems(box: DraftBox): {
  section: ComposerAddSection | null
  pick: (id: string) => boolean
} {
  const { t } = useTranslation('plugin-views')
  const actions = useSlotActions('menu.item', { ...draftPlace(box), facts: { in: 'composer' } })
  return {
    section:
      actions.length === 0
        ? null
        : {
            title: t('slots.fromPlugins'),
            rows: actions.map(({ key, label, plugin, icon, live }) => ({
              id: key,
              label,
              description: plugin.title,
              icon: <Glyph icon={icon} />,
              disabled: live,
            })),
          },
    pick: (id) => {
      const action = actions.find(({ key }) => key === id)
      action?.open()
      return action !== undefined
    },
  }
}
