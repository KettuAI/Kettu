// Settings > Conversations: archiving the sessions left without activity. The page tells how many
// go before a choice that archives more than the one in effect applies.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  asksBeforeIdleArchive,
  IDLE_ARCHIVE_DAYS,
  type IdleArchiveDays,
} from '@shared/idle-archive'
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
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { useIdleArchiveChoice } from './idle-archive-choice'
import { ControlError, SetButton, SettingSelect } from './controls'
import { useApply } from './use-apply'

const OFF = 'off'

export function IdleArchive() {
  const { t } = useTranslation(['settings', 'common'])
  const { request } = useHostScope()
  const current = useIdleArchiveChoice()
  const [apply, error, clearError] = useApply()
  const [counting, setCounting] = useState(false)
  const [countError, setCountError] = useState<string | null>(null)
  const [asked, setAsked] = useState<{ days: IdleArchiveDays; count: number } | null>(null)
  const [open, setOpen] = useState(false)

  const save = (days: IdleArchiveDays | null) =>
    void apply({ general: { archiveInactiveDays: days, archiveInactiveConfirmedDays: days } })

  const choose = async (days: IdleArchiveDays | null) => {
    setCountError(null)
    clearError()
    const asks = days === null ? 'no' : asksBeforeIdleArchive(current, days)
    if (days === null || asks === 'no') return save(days)
    setCounting(true)
    try {
      const { count } = await request('sessions.countInactive', { days })
      if (count === 0 && asks === 'if-any') return save(days)
      setAsked({ days, count })
      setOpen(true)
    } catch (e) {
      setCountError(errorMessage(e))
    } finally {
      setCounting(false)
    }
  }

  const { days } = current
  return (
    <>
      <ControlError error={countError ?? error} />
      {current.waiting && days !== null && (
        <SetButton loading={counting} onClick={() => void choose(days)}>
          {t('conversation.archiveInactive.review')}
        </SetButton>
      )}
      <SettingSelect
        label={t('conversation.archiveInactive.name')}
        value={days === null ? OFF : String(days)}
        disabled={counting}
        options={[
          { value: OFF, label: t('conversation.archiveInactive.off') },
          ...IDLE_ARCHIVE_DAYS.map((value) => ({
            value: String(value),
            label: t('conversation.archiveInactive.days', { days: value }),
          })),
        ]}
        onChange={(value) =>
          void choose(IDLE_ARCHIVE_DAYS.find((item) => String(item) === value) ?? null)
        }
      />
      <AlertDialog protected surface="confirm" open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('conversation.archiveInactive.dialogTitle', { days: asked?.days })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {asked?.count
                ? t('conversation.archiveInactive.dialogCount', { count: asked.count })
                : t('conversation.archiveInactive.dialogNone')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (asked) save(asked.days)
                setOpen(false)
              }}
            >
              {t('conversation.archiveInactive.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
