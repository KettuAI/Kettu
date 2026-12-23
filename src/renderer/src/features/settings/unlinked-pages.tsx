// Settings › Artifacts: the pages of the Kettu account that no artifact of the host is known to
// have. They only ever go when the user stops them here.

import { useState, type MouseEvent } from 'react'
import { ShapesIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { CLOUDFLARE_FREE_WORKERS, type SharingFailure, type UnlinkedPage } from '@shared/sharing'
import { Icon } from '@renderer/components/affect/app-shell'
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
import { toast } from '@renderer/components/ui/toast'
import { mediumAgo } from '@renderer/lib/format'
import { isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, Pill, SetButton } from './controls'
import { ItemLine, Thing } from './rows'

/** One such page: its address, who can open it and since when it is there, to open or stop. */
export function UnlinkedRow({ page }: { page: UnlinkedPage }) {
  const { sharing } = useHostScope()
  const { t } = useTranslation(['settings', 'artifacts', 'common'])
  const now = useNow()
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<SharingFailure | null>(null)
  const address = page.url.replace(/^https?:\/\//, '').replace(/\/$/, '')
  // As in the share panel: one that is not public opens through a one-time address, except in the
  // web client, where a window opened after a request may be blocked.
  const open = (): void => {
    if (isWeb || page.access === 'public') {
      window.open(page.url, '_blank', 'noreferrer')
      return
    }
    void sharing.openPage(page.ref).then((result) => {
      window.open('url' in result ? result.url : page.url, '_blank', 'noreferrer')
    })
  }
  const stop = async (): Promise<void> => {
    setBusy(true)
    setFailure(null)
    const result = await sharing.stopPage(page.ref)
    setBusy(false)
    if ('failed' in result) setFailure(result.failed)
    else toast(t('sharing.published.unpublished'))
  }
  return (
    <div className="ui-sg-row">
      <Thing
        mark={<Icon icon={ShapesIcon} size={20} />}
        name={
          <>
            <a
              href={page.url}
              target="_blank"
              rel="noreferrer"
              dir="ltr"
              className="k-link k-mono k-name"
              onClick={(event: MouseEvent) => {
                event.preventDefault()
                open()
              }}
            >
              {address}
            </a>
            <Pill>{t(`artifacts:share.access.${page.access}`)}</Pill>
          </>
        }
      >
        {page.createdAt !== null && (
          <ItemLine>
            {t('sharing.unlinked.published', { ago: mediumAgo(page.createdAt, now) })}
          </ItemLine>
        )}
      </Thing>
      <span className="ui-sg-control">
        {failure && (
          <ControlError
            error={t(`artifacts:share.failures.${failure}`, { count: CLOUDFLARE_FREE_WORKERS })}
          />
        )}
        <SetButton variant="ghost" onClick={open}>
          {t('sharing.unlinked.open')}
        </SetButton>
        <SetButton variant="ghost" loading={busy} onClick={() => setAsking(true)}>
          {t('sharing.published.unpublish')}
        </SetButton>
      </span>
      <AlertDialog protected surface="publish" open={asking} onOpenChange={setAsking}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('sharing.published.unpublishTitle', { title: address })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t('sharing.unlinked.stopBody')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setAsking(false)
                void stop()
              }}
            >
              {t('sharing.published.unpublish')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
