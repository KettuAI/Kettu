import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import type { WorkItem } from '@renderer/features/sidebar/running-work'
import { RunningWorkList } from '@renderer/features/sidebar/running-work-list'

export interface SwitchWorkCheck {
  items: WorkItem[]
  unverified: boolean
}

/**
 * Asks before a message hands the session to another agent while its own still runs background
 * work (or could not be verified), which stops with the agent's session. Cancel leaves the message
 * in the composer.
 */
export function SwitchConfirm({
  work,
  agentName,
  currentName,
  onAnswer,
}: {
  /** What stops or whether the check failed; null while nothing is asked. */
  work: SwitchWorkCheck | null
  agentName: string
  currentName: string
  onAnswer: (go: boolean) => void
}) {
  const { t } = useTranslation(['composer', 'common'])
  // Keep the last prompt drawn while the dialog closes.
  const [shown, setShown] = useState<SwitchWorkCheck | null>(null)
  if (work && work !== shown) setShown(work)
  const items = shown?.items ?? []
  const unknownOnly = (shown?.unverified ?? false) && items.length === 0
  return (
    <AlertDialog open={work !== null} onOpenChange={(open) => !open && onAnswer(false)}>
      <AlertDialogContent className="gap-0 px-5.5 pt-5 pb-4.5 data-[size=default]:sm:max-w-[440px]">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {unknownOnly
              ? t('switchAgent.stopUnknownTitle', { agent: agentName })
              : t('switchAgent.stopTitle', { agent: agentName })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {unknownOnly
              ? t('switchAgent.stopUnknownBody', { current: currentName })
              : t('switchAgent.stopBody', { current: currentName })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {items.length > 0 && <RunningWorkList items={items} className="mt-3.5" />}
        <AlertDialogFooter className="mt-4.5">
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => onAnswer(true)}>
            {unknownOnly ? t('switchAgent.stopUnknownConfirm') : t('switchAgent.stopConfirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
