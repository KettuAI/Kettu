// Persistent Prompt Stash trigger button placed in the ChatComposer extra slot
// (left of the model picker). When the composer holds a draft, clicking stashes it so
// the box clears immediately (e.g. to steer or rewrite). When empty, clicking toggles
// the upward-expanding stash tray (including an empty-state guide when 0 items exist).

import { memo } from 'react'
import { Archive02Icon, ArchiveArrowDownIcon } from '@hugeicons/core-free-icons'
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
  count,
  disabled,
  onStash,
  onToggleTray,
}: {
  draft: StashDraft
  count: number
  disabled: boolean
  onStash: () => void
  onToggleTray: () => void
}) {
  const { t } = useTranslation('composer')
  const hasDraft = useBoxText(draft, draft.holds)
  const phone = usePhoneWindow()
  const shortcut = formatShortcut(PROMPT_STASH_SHORTCUT)
  const ariaShortcut = toAriaKeyShortcuts(PROMPT_STASH_SHORTCUT, platform)
  // Stashing mutates the composer so it follows `disabled`; viewing the stash tray stays available.
  const buttonDisabled = hasDraft && disabled
  const ariaLabel = hasDraft
    ? t('stash.triggerLabel')
    : count > 0
      ? t('stash.regionLabel', { count })
      : t('stash.triggerBoxLabel')

  const tooltipContent = hasDraft ? (
    phone ? (
      t('stash.triggerLabel')
    ) : (
      <Trans
        t={t}
        i18nKey="stash.triggerTooltip"
        values={{ shortcut }}
        components={{ shortcut: <span className="opacity-60" /> }}
      />
    )
  ) : count > 0 ? (
    phone ? (
      t('stash.regionLabel', { count })
    ) : (
      <Trans
        t={t}
        i18nKey="stash.triggerBoxTooltipCount"
        count={count}
        values={{ count, shortcut }}
        components={{ shortcut: <span className="opacity-60" /> }}
      />
    )
  ) : phone ? (
    t('stash.triggerBoxLabel')
  ) : (
    <Trans
      t={t}
      i18nKey="stash.triggerBoxTooltip"
      values={{ shortcut }}
      components={{ shortcut: <span className="opacity-60" /> }}
    />
  )

  return (
    <span className="ks-stash-trigger-wrap" data-visible="">
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className="ks-stash-trigger focus-ring"
              data-kettu-slot="composer-stash-trigger"
              aria-label={ariaLabel}
              aria-keyshortcuts={!buttonDisabled ? ariaShortcut : undefined}
              disabled={buttonDisabled}
              onClick={() => {
                if (hasDraft) onStash()
                else onToggleTray()
              }}
            />
          }
        >
          <Glyph icon={hasDraft ? ArchiveArrowDownIcon : Archive02Icon} size={16} />
          {count > 0 && (
            <span className="ks-stash-trigger__badge" aria-hidden>
              {count}
            </span>
          )}
        </TooltipTrigger>
        <TooltipContent>{tooltipContent}</TooltipContent>
      </Tooltip>
    </span>
  )
})
