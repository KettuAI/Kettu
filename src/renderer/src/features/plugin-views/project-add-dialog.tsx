// Host-level confirmation dialog shown whenever a plugin calls `projects.add({ path, name? })`.
// Rendered inside a protected top-layer permission overlay so custom themes cannot obscure or spoof
// the path.

import { useCallback, useRef, useState } from 'react'
import { Folder01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { DialogList, DialogListItem, DialogSub } from '@renderer/components/ui/dialog-parts'
import { toast } from '@renderer/components/ui/toast'
import { countdown } from '@renderer/lib/format'
import { errorCode, errorMessage, hostAt } from '@renderer/lib/host'
import { useSeconds } from '@renderer/lib/use-now'
import { useResolvedHostLabel } from '@renderer/stores/hosts'
import {
  removePluginProjectAdd,
  usePluginProjectAddsStore,
  type PluginProjectAddItem,
} from '@renderer/stores/plugin-project-adds'

/** Mounted once for the window: renders pending plugin `projects.add` confirmation dialogs one at a time. */
export function PluginProjectAddDialog() {
  const asks = usePluginProjectAddsStore((s) => s.asks)
  const ask = asks[0] ?? null
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const popup = useRef<HTMLDivElement>(null)
  const { t } = useTranslation(['plugin-views', 'bots', 'session'])

  const answer = useCallback(
    async (allow: boolean) => {
      if (!ask || busyRef.current) return
      busyRef.current = true
      setBusy(true)
      try {
        await hostAt(ask.hostId, 'plugins.answerProjectAdd', {
          requestId: ask.requestId,
          allow,
        })
        removePluginProjectAdd(ask.hostId, ask.requestId)
      } catch (error) {
        // Answered elsewhere first or expired; remove locally if the settled event has not yet.
        if (errorCode(error) === 'not_found') {
          removePluginProjectAdd(ask.hostId, ask.requestId)
        } else {
          toast(t('plugin-views:projectAdd.failed', { error: errorMessage(error) }), undefined, {
            tone: 'warning',
          })
        }
      } finally {
        busyRef.current = false
        setBusy(false)
      }
    },
    [ask, t],
  )

  return (
    <Dialog
      protected
      surface="permission"
      open={ask !== null}
      onOpenChange={(next, details) => {
        if (next) return
        // Require an explicit choice: ignore outside clicks; Escape explicitly declines.
        if (details.reason === 'escape-key') void answer(false)
      }}
    >
      <DialogContent ref={popup} initialFocus={popup} size="confirm" showCloseButton={false}>
        {ask && (
          <ProjectAddCard
            key={`${ask.hostId ?? 'local'}:${ask.requestId}`}
            ask={ask}
            queueCount={asks.length}
            busy={busy}
            onAnswer={answer}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function ProjectAddCard({
  ask,
  queueCount,
  busy,
  onAnswer,
}: {
  ask: PluginProjectAddItem
  queueCount: number
  busy: boolean
  onAnswer: (allow: boolean) => Promise<void>
}) {
  const { t } = useTranslation(['plugin-views', 'bots', 'session'])
  const hostName = useResolvedHostLabel(ask.hostId, ask.hostName)
  const now = useSeconds()
  const remainingMs = Math.max(0, ask.expiresAt - now)

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('plugin-views:projectAdd.title')}</DialogTitle>
        <DialogDescription>
          {ask.hostId
            ? t('plugin-views:projectAdd.descriptionHost', {
                plugin: ask.pluginTitle,
                host: hostName,
              })
            : t('plugin-views:projectAdd.description', { plugin: ask.pluginTitle })}
        </DialogDescription>
        <DialogSub className="tabular-nums">
          {t('plugin-views:projectAdd.expiresIn', { time: countdown(remainingMs) })}
          {queueCount > 1 &&
            ` · ${t('plugin-views:projectAdd.queue', { current: 1, total: queueCount })}`}
        </DialogSub>
      </DialogHeader>
      <DialogList>
        <DialogListItem
          icon={Folder01Icon}
          mono
          meta={
            ask.customName
              ? t('plugin-views:projectAdd.nameMeta', { name: ask.name })
              : ask.hostId
                ? hostName
                : undefined
          }
        >
          <span dir="ltr" data-selectable="" className="break-all">
            {ask.path}
          </span>
        </DialogListItem>
      </DialogList>
      {ask.reason && <p className="text-small text-secondary">{ask.reason}</p>}
      <DialogFooter>
        <Button size="md" variant="outline" disabled={busy} onClick={() => void onAnswer(false)}>
          {t('bots:targetAccess.decline')}
        </Button>
        <Button size="md" disabled={busy} onClick={() => void onAnswer(true)}>
          {t('plugin-views:projectAdd.confirm')}
        </Button>
      </DialogFooter>
    </>
  )
}
