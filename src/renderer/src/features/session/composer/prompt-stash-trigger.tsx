// Auto-appearing Prompt Stash trigger button placed in the ChatComposer extra slot
// (left of the model picker). Reserves a fixed slot width and fades via opacity so
// adjacent toolbar controls never shift horizontally while typing or sending.

import { memo } from 'react'
import { ArchiveArrowDownIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { PROMPT_STASH_SHORTCUT } from '@shared/prompt-stash'
import { toAriaKeyShortcuts } from '@shared/shortcuts'
import { Trans } from '@renderer/components/trans'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { formatShortcut, platform } from '@renderer/lib/platform'
import { useBoxText, type StashDraft } from './use-prompt-box'

export const PromptStashTrigger = memo(function PromptStashTrigger({
  draft,
  disabled,
  onStash,
}: {
  draft: StashDraft
  disabled: boolean
  onStash: () => void
}) {
  const { t } = useTranslation('composer')
  const visible = useBoxText(draft, draft.holds) && !disabled
  const phone = usePhoneWindow()
  const shortcut = formatShortcut(PROMPT_STASH_SHORTCUT)
  const ariaShortcut = toAriaKeyShortcuts(PROMPT_STASH_SHORTCUT, platform)

  return (
    <span
      className="ks-stash-trigger-wrap"
      data-visible={visible ? '' : undefined}
      aria-hidden={!visible || undefined}
    >
      <Tooltip open={visible ? undefined : false}>
        <TooltipTrigger
          render={
            <button
              type="button"
              className="ks-stash-trigger focus-ring"
              data-kettu-slot="composer-stash-trigger"
              aria-label={t('stash.triggerLabel')}
              aria-keyshortcuts={visible ? ariaShortcut : undefined}
              tabIndex={visible ? 0 : -1}
              disabled={!visible}
              onClick={onStash}
            />
          }
        >
          <Glyph icon={ArchiveArrowDownIcon} size={16} />
        </TooltipTrigger>
        <TooltipContent>
          {phone ? (
            t('stash.triggerLabel')
          ) : (
            <Trans
              t={t}
              i18nKey="stash.triggerTooltip"
              values={{ shortcut }}
              components={{ shortcut: <span className="opacity-60" /> }}
            />
          )}
        </TooltipContent>
      </Tooltip>
    </span>
  )
})
