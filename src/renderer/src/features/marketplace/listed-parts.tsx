// What the page of any listing of the Kettu Marketplace shares: its words in the reader's language,
// who made it, its menu, and what stands in place of Install where it can not be installed.

import type { ReactNode } from 'react'
import { ArrowUp02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { CommunityNeeds } from '@shared/market-community'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { openUpdatesFromCommand } from '@renderer/features/updates/open-updates'
import { ItemNotice } from './item-frame'
import { ItemButton } from './market-item'

/** Over an item this Kettu is too old for. */
export function NeedsKettuNotice({ needs }: { needs: CommunityNeeds }) {
  const { t } = useTranslation('marketplace')
  return (
    <ItemNotice
      icon={ArrowUp02Icon}
      warn
      title={t('share.updateKettu')}
      line={t('share.needsKettu', { needed: needs.kettu, current: needs.current })}
    />
  )
}

/** In place of Install, where this Kettu is too old for the item. */
export function UpdateKettu() {
  const { t } = useTranslation('marketplace')
  return (
    <ItemButton deed="warn" onClick={openUpdatesFromCommand}>
      {t('share.updateKettu')}
    </ItemButton>
  )
}

/** Install as others see it, drawn but off, since its publisher looks at it here. */
export function PreviewButton({ children }: { children: ReactNode }) {
  const { t } = useTranslation('marketplace')
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="mkt-go-off" tabIndex={0} />}>
        <ItemButton deed="get" disabled onClick={() => {}}>
          {children}
        </ItemButton>
      </TooltipTrigger>
      <TooltipContent>{t('community.preview.installOff')}</TooltipContent>
    </Tooltip>
  )
}
