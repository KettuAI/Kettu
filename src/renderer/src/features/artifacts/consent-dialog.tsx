import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ArtifactConsentAsk } from '@shared/artifact-capabilities'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import { DialogSub } from '@renderer/components/ui/dialog-parts'
import { toast } from '@renderer/components/ui/toast'
import { basename } from '@renderer/lib/format'
import { errorCode, errorMessage, hostAt } from '@renderer/lib/host'
import { onArtifactEvent } from '@renderer/stores/artifacts'
import { findProjectForPath, useProjectsStore } from '@renderer/stores/projects'

/** A host's question, with the host that asked: null for this computer. */
type Ask = ArtifactConsentAsk & { hostId: string | null }

function same(a: Pick<Ask, 'requestId' | 'hostId'>, b: Pick<Ask, 'requestId' | 'hostId'>): boolean {
  return a.requestId === b.requestId && a.hostId === b.hostId
}

/**
 * What an artifact's page asks to use, asked by Kettu outside the page: the host's question for
 * an artifact this window shows, one at a time. Another window or device answering it first, or
 * the artifact closing, takes it away.
 */
export function ArtifactConsentDialog() {
  const { t } = useTranslation('artifacts')
  const [asks, setAsks] = useState<Ask[]>([])
  const [busy, setBusy] = useState(false)
  const projects = useProjectsStore((s) => s.projects)

  useEffect(
    () =>
      onArtifactEvent((event, hostId) => {
        if (event.type === 'artifacts.consentAsked') {
          const ask = { ...event.ask, hostId }
          setAsks((list) => (list.some((a) => same(a, ask)) ? list : [...list, ask]))
        } else if (event.type === 'artifacts.consentSettled') {
          const settled = { requestId: event.requestId, hostId }
          setAsks((list) => list.filter((a) => !same(a, settled)))
        }
      }),
    [],
  )

  const ask = asks[0] ?? null
  const answer = async (allow: boolean): Promise<void> => {
    if (!ask || busy) return
    setBusy(true)
    try {
      await hostAt(ask.hostId, 'artifacts.consent', { requestId: ask.requestId, allow })
    } catch (error) {
      // Answered elsewhere first, which the settled event also says.
      if (errorCode(error) !== 'not_found') {
        toast(t('consent.failed', { error: errorMessage(error) }), undefined, { tone: 'warning' })
      }
    } finally {
      setAsks((list) => list.filter((a) => !same(a, ask)))
      setBusy(false)
    }
  }

  const project = ask
    ? (findProjectForPath(projects, ask.project)?.name ?? basename(ask.project))
    : ''
  const agent = ask?.agent ?? t('consent.yourAgent')
  return (
    <AlertDialog
      protected
      surface="permission"
      open={ask !== null}
      onOpenChange={(open) => !open && void answer(false)}
    >
      <AlertDialogContent>
        {ask && (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {ask.capability === 'files'
                  ? t('consent.filesTitle', { title: ask.title, project })
                  : t('consent.sampleTitle', { title: ask.title, agent })}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {ask.capability === 'files'
                  ? t('consent.filesBody')
                  : t('consent.sampleBody', { agent })}
              </AlertDialogDescription>
              <DialogSub>
                {ask.capability === 'files'
                  ? t('consent.filesSub')
                  : t('consent.sampleSub', { agent })}
              </DialogSub>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>{t('consent.deny')}</AlertDialogCancel>
              <Button size="md" disabled={busy} onClick={() => void answer(true)}>
                {t('consent.allow')}
              </Button>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  )
}
