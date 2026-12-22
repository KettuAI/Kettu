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
import { Button } from '@renderer/components/ui/button'
import { DialogNote } from '@renderer/components/ui/dialog-parts'
import { sessionTitle } from '@renderer/stores/sessions'
import {
  continueInNewSession,
  restartSession,
  useRestartQuestion,
  type RestartQuestion,
} from './restart-model'
import type { WorkItem, WorkKind } from './running-work'
import { RunningWorkList } from './running-work-list'

const COUNTED = ['command', 'task', 'subagent', 'scheduled'] as const satisfies readonly WorkKind[]

/** How many of each kind stop, such as "2 background commands and 1 sub-agent". */
function useCounts(items: readonly WorkItem[]): string {
  const { t, i18n } = useTranslation('sidebar')
  const parts = COUNTED.flatMap((kind) => {
    const own = items.filter((item) => item.kind === kind)
    const count = own.reduce((sum, item) => sum + Math.max(1, item.count), 0)
    return count > 0 ? [t(`restart.count.${kind}`, { count })] : []
  })
  if (items.some((item) => item.kind === 'background')) {
    parts.push(t(parts.length > 0 ? 'restart.count.background' : 'restart.count.backgroundOnly'))
  }
  return new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(parts)
}

/** What a restart of a session asks first, mounted once for the window. */
export function RestartDialog() {
  const { t } = useTranslation(['sidebar', 'common'])
  const question = useRestartQuestion((s) => s.question)
  // The last question stays drawn while the dialog closes.
  const [shown, setShown] = useState<RestartQuestion | null>(null)
  if (question && question !== shown) setShown(question)
  const items = shown?.items ?? []
  const counts = useCounts(items)
  const close = () => useRestartQuestion.setState({ question: null })
  const restart = (when: 'now' | 'afterTurn') => {
    if (shown) restartSession(shown.summary.id, when)
    close()
  }
  const title = shown ? sessionTitle(shown.summary) : ''
  return (
    <AlertDialog open={!!question} onOpenChange={(open) => !open && close()}>
      <AlertDialogContent>
        {shown?.refused !== undefined ? (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>{t('restart.refusedTitle', { title })}</AlertDialogTitle>
              <AlertDialogDescription>
                {shown.refused} {t('restart.refusedBody')}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => {
                  continueInNewSession(shown.summary)
                  close()
                }}
              >
                {t('restart.continueInNew')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </>
        ) : (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>{t('restart.title', { title })}</AlertDialogTitle>
              <AlertDialogDescription>
                {t(shown?.turn ? 'restart.bodyTurn' : 'restart.body')}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {items.length > 0 && (
              <>
                <DialogNote tone="warn">{t('restart.stops', { what: counts })}</DialogNote>
                <RunningWorkList items={items} />
              </>
            )}
            {shown?.unverified && <DialogNote tone="warn">{t('restart.unknown')}</DialogNote>}
            {!!shown?.terminals && (
              <DialogNote tone="info">
                {t('restart.terminals', { count: shown.terminals })}
              </DialogNote>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
              {shown?.turn && (
                <Button variant="outline" size="md" onClick={() => restart('afterTurn')}>
                  {t('restart.afterTurn')}
                </Button>
              )}
              <AlertDialogAction onClick={() => restart('now')}>
                {t(shown?.turn ? 'restart.stopNow' : 'restart.now')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  )
}
