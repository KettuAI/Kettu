// Host-level confirmation card shown whenever a plugin calls `projects.add({ path, name? })`.
// Uses the same `PermissionRequest` confirmation card as `register_project`, rendered inside a
// protected top-layer permission overlay so custom themes cannot obscure or spoof the path.

import { useCallback, useRef, useState } from 'react'
import { Cancel01Icon, Folder01Icon, FolderAddIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { Icon } from '@renderer/components/affect/app-shell'
import { PermissionRequest } from '@renderer/components/affect/permission-request'
import { Dialog, DialogContent, DialogTitle } from '@renderer/components/ui/dialog'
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
import { PluginTile } from './plugin-tile'

/** Mounted once for the window: renders pending plugin `projects.add` confirmation cards one at a time. */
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
      <DialogContent
        ref={popup}
        initialFocus={popup}
        showCloseButton={false}
        className="w-full max-w-[calc(100%-2rem)] gap-0 rounded-card border-0 bg-transparent p-0 shadow-none sm:max-w-120"
      >
        {ask && (
          <>
            <DialogTitle className="sr-only">
              <Trans
                t={t}
                i18nKey="session:permission.card.title"
                values={{
                  agent: ask.pluginTitle,
                  action: t('bots:targetAccess.wantsRegisterProject'),
                }}
                components={{ b: <span /> }}
              />
            </DialogTitle>
            <div className="ks-thread min-w-0">
              <ProjectAddCard
                key={`${ask.hostId ?? 'local'}:${ask.requestId}`}
                ask={ask}
                queueCount={asks.length}
                busy={busy}
                onAnswer={answer}
              />
            </div>
          </>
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
    <PermissionRequest
      className="ks-permission ks-bot-access"
      agent={{
        name: ask.pluginTitle,
        avatar: <PluginTile name={ask.pluginName} icon={ask.pluginIcon} size={20} />,
      }}
      action={t('bots:targetAccess.wantsRegisterProject')}
      target={`${ask.name} · ${hostName}`}
      toolIcon={<Icon icon={FolderAddIcon} size={12} />}
      risk="risky"
      reason={ask.reason || undefined}
      scopes={['once']}
      decision={null}
      onDecisionChange={(next) => {
        if (!next) return
        void onAnswer(next.allow)
      }}
      revocable={false}
      disabled={busy}
      labels={{
        title: (name, what) => (
          <Trans
            t={t}
            i18nKey="session:permission.card.title"
            values={{ agent: name, action: what }}
            components={{ b: <b dir="auto" /> }}
          />
        ),
        risk: () => t('bots:targetAccess.needsConfirm'),
        allow: () => (
          <>
            <Icon icon={FolderAddIcon} size={14} />
            {t('plugin-views:projectAdd.confirm')}
          </>
        ),
        deny: (
          <>
            <Icon icon={Cancel01Icon} size={14} />
            {t('bots:targetAccess.decline')}
          </>
        ),
      }}
    >
      <div className="ks-bot-access__body">
        <div className="flex flex-col gap-1.5 rounded-lg bg-subtle px-2.5 py-2 text-small">
          <div className="flex items-start gap-1.5 text-primary">
            <span className="mt-0.5 shrink-0 text-secondary">
              <Icon icon={Folder01Icon} size={14} />
            </span>
            <span
              dir="ltr"
              data-selectable=""
              className="min-w-0 flex-1 font-mono text-code leading-4.5 break-all"
            >
              {ask.path}
            </span>
          </div>
          {ask.customName && (
            <div className="flex items-baseline gap-1.5 pl-5 text-caption text-secondary">
              <span className="shrink-0 text-tertiary">{t('plugin-views:projectAdd.name')}:</span>
              <span className="min-w-0 truncate font-medium text-primary" dir="auto">
                {ask.name}
              </span>
            </div>
          )}
        </div>
        <div className="flex items-center justify-between gap-2 text-caption text-tertiary">
          <span className="tabular-nums">
            {t('plugin-views:projectAdd.expiresIn', { time: countdown(remainingMs) })}
          </span>
          {queueCount > 1 && (
            <span className="tabular-nums">
              {t('plugin-views:projectAdd.queue', { current: 1, total: queueCount })}
            </span>
          )}
        </div>
      </div>
    </PermissionRequest>
  )
}
