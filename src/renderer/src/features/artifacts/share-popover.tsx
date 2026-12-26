// The viewer's Share button and the popover its panel opens in. The button says who can open the
// page once others can. Main holds the accounts and makes every request.

import { useEffect, useState } from 'react'
import { Globe02Icon, LockPasswordIcon, Share08Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ShareAccess } from '@shared/sharing'
import { Icon, Popover } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { ArtifactHostScope } from './artifact-host-scope'
import { SharePanel } from './share-panel'
import { useShare, type ShareProps } from './use-share'
import './viewer.css'

interface ShareButtonProps extends ShareProps {
  /** Opened from elsewhere, as a card's menu does: the panel alone, where it is put. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Keep the Share trigger button visible even when `open` is controlled externally. */
  showButton?: boolean
  /** Its icon alone, where the bar has no room for its word. */
  compact?: boolean
  /** Told who else can open the page, null for nobody, where another control says it. */
  onOthers?: (others: SharedWith) => void
}

/** Who besides the user can open a page, at the widest it may stand. */
export type SharedWith = Exclude<ShareAccess, 'private'> | null

/** Publishing happens on the artifact's host, with that host's accounts. */
export function ShareButton(props: ShareButtonProps) {
  return (
    <ArtifactHostScope id={props.id}>
      {/* Another artifact in the same viewer starts afresh: nothing typed or said carries over. */}
      <ShareButtonBody key={props.id} {...props} />
    </ArtifactHostScope>
  )
}

function ShareButtonBody({
  open: asked,
  onOpenChange,
  showButton,
  compact = false,
  onOthers,
  ...props
}: ShareButtonProps) {
  const { t } = useTranslation('artifacts')
  const [own, setOwn] = useState(false)
  const open = asked ?? own
  const setOpen = onOpenChange ?? setOwn
  const renderTrigger = showButton ?? asked === undefined
  const share = useShare(props, open, () => setOpen(true))
  const close = (): void => {
    setOpen(false)
    share.closed()
  }
  // Only who else can open it is worth a word; a private page reads as Share.
  const others = (share.page || share.pending) && share.access !== 'private' ? share.access : null
  useEffect(() => onOthers?.(others), [others, onOthers])
  const word = others ? t(`share.access.${others}`) : t('share.button')
  // With no room for the word, the icon says it, as on the artifact's card.
  const mark =
    others === 'public' ? Globe02Icon : others === 'code' ? LockPasswordIcon : Share08Icon
  return (
    <span className="ui-as-anchor k-share">
      {renderTrigger && (
        // A button of its own with and without the word: one that changed would glide to its width.
        <Tooltip key={compact ? 'icon' : 'word'}>
          <TooltipTrigger
            render={
              <Button
                variant="secondary"
                size="sm"
                aria-label={others ? t('share.openShared', { access: word }) : t('share.button')}
                aria-expanded={open}
                icon={compact ? <Icon icon={mark} size={14} /> : undefined}
                data-compact={compact || undefined}
                onClick={() => (open ? close() : setOpen(true))}
              />
            }
          >
            {compact ? null : (
              // As wide as its longest word, so the buttons beside it never move.
              <span className="k-share-word">
                <span>
                  <Icon icon={Share08Icon} size={14} />
                  {word}
                </span>
                {[t('share.button'), t('share.access.code'), t('share.access.public')].map(
                  (other) => (
                    <span key={other} aria-hidden>
                      <Icon icon={Share08Icon} size={14} />
                      {other}
                    </span>
                  ),
                )}
              </span>
            )}
          </TooltipTrigger>
          <TooltipContent>
            {others ? t('share.openShared', { access: word }) : t('share.button')}
          </TooltipContent>
        </Tooltip>
      )}
      <Popover open={open} onClose={close} align="end" className="ui-as-menu k-share__pop">
        <SharePanel
          share={share}
          onSettings={() => {
            close()
            share.toSettings()
          }}
        />
      </Popover>
    </span>
  )
}
