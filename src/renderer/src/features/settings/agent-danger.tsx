// Naming, coloring and removing an agent.

import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { AgentStatus } from '@shared/agent-host'
import { AGENT_COLORS, AGENT_NAME_CHARS, isAgentColor } from '@shared/settings'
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
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import {
  DialogCode,
  DialogLedger,
  DialogNote,
  DialogOption,
} from '@renderer/components/ui/dialog-parts'
import { RadioGroup, RadioGroupItem } from '@renderer/components/ui/radio-group'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { openAgentSettings } from '@renderer/stores/view'
import { useAction } from './agent-helpers'
import { ControlError, DangerButton, SetButton } from './controls'
import {
  DIALOG_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from './settings-dialog'
import { Notice, RowFrame, RowGroup, RowText } from './rows'
import { useScopedDot } from './use-scoped-dot'

/** Remove an agent; a default one simply stops being registered. */
export function DangerGroup({ status }: { status: AgentStatus }) {
  const { api } = useHostScope()
  const { t } = useTranslation('settings')
  const [removing, setRemoving] = useState(false)
  const [fallbackOpen, setFallbackOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [canOfferFallback, setCanOfferFallback] = useState(false)
  const created = !!status.configDir?.created

  const remove = async (
    trashFolder: boolean,
    options?: { permanent?: boolean; fromFallback?: boolean },
  ): Promise<void> => {
    if (busy) return
    setRemoving(false)
    setBusy(true)
    setError(null)
    try {
      await api.settings.removeAgent(
        status.id,
        trashFolder,
        options?.permanent ? { permanent: true } : undefined,
      )
      setFallbackOpen(false)
      setCanOfferFallback(false)
      openAgentSettings(null)
    } catch (e) {
      const reason = errorMessage(e)
      setError(reason)
      const offerFallback = created && (trashFolder || options?.fromFallback === true)
      setCanOfferFallback(offerFallback)
      if (offerFallback) setFallbackOpen(true)
      setBusy(false)
    }
  }

  return (
    <section className="k-group">
      <RowGroup>
        {status.color && <ColorRow status={status} />}
        <RowFrame
          text={
            <RowText name={t('agents.remove.name')} description={t('agents.remove.description')} />
          }
        >
          <DangerButton busy={busy} onClick={() => setRemoving(true)}>
            {t('agents.remove.buttonEllipsis')}
          </DangerButton>
        </RowFrame>
      </RowGroup>
      {error && (
        <Notice
          variant="error"
          title={t(
            canOfferFallback ? 'agents.remove.trashFailedTitle' : 'agents.remove.failedTitle',
            {
              name: status.name,
            },
          )}
          action={
            canOfferFallback ? (
              <SetButton size="sm" disabled={busy} onClick={() => setFallbackOpen(true)}>
                {t('agents.remove.chooseFallback')}
              </SetButton>
            ) : undefined
          }
        >
          <p className="m-0 wrap-anywhere" data-selectable="">
            {error}
          </p>
        </Notice>
      )}
      <RemoveDialog
        status={status}
        open={removing}
        onOpenChange={setRemoving}
        onConfirm={(trashFolder) => void remove(trashFolder)}
      />
      {created && (
        <TrashFallbackDialog
          status={status}
          open={fallbackOpen}
          busy={busy}
          error={error}
          onOpenChange={(next) => {
            if (!busy) setFallbackOpen(next)
          }}
          onDeletePermanently={() => void remove(true, { permanent: true, fromFallback: true })}
          onKeepFolderAndRemove={() => void remove(false, { fromFallback: true })}
        />
      )}
    </section>
  )
}

/** The dot an added agent's mark carries, chosen from the palette. */
function ColorRow({ status }: { status: AgentStatus }) {
  const { api } = useHostScope()
  const { t } = useTranslation('settings')
  const color = useScopedDot(status)
  const [act, busy, error] = useAction()
  return (
    <RowFrame
      text={<RowText name={t('agents.color.name')} description={t('agents.color.description')} />}
    >
      <ControlError error={error} />
      <RadioGroup
        aria-label={t('agents.color.name')}
        value={color}
        disabled={busy}
        onValueChange={(next) => {
          if (isAgentColor(next)) act(() => api.settings.setAgentColor(status.id, next))
        }}
        className="k-swatches"
      >
        {AGENT_COLORS.map((option) => (
          <RadioGroupItem
            key={option}
            value={option}
            aria-label={t(`agents.color.${option}`)}
            title={t(`agents.color.${option}`)}
            style={{ backgroundColor: `var(--agent-${option})` }}
            className="size-4.5 shadow-none data-checked:border-0 data-checked:shadow-[0_0_0_2px_var(--bg-surface),0_0_0_3.5px_var(--control-on)]"
          />
        ))}
      </RadioGroup>
    </RowFrame>
  )
}

function RemoveDialog({
  status,
  open,
  onOpenChange,
  onConfirm,
}: {
  status: AgentStatus
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: (trashFolder: boolean) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const created = !!status.configDir?.created
  const [trash, setTrash] = useState(false)
  return (
    <AlertDialog protected surface="confirm" open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('agents.remove.title', { name: status.name })}</AlertDialogTitle>
          <AlertDialogDescription>
            {created ? t('agents.remove.bodyCreated') : t('agents.remove.body')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {created ? (
          <div className="flex flex-col gap-2">
            <DialogOption
              checked={trash}
              onCheckedChange={setTrash}
              label={t('agents.remove.trash')}
              hint={t('agents.remove.trashHint')}
            />
            {status.harnessId === 'antigravity' && !status.isDefault && trash && (
              <DialogNote tone="info">
                <Trans
                  t={t}
                  i18nKey="agents.antigravity.removeSafeHint"
                  components={{ code: <code className="font-mono text-code" /> }}
                />
              </DialogNote>
            )}
          </div>
        ) : (
          <DialogLedger
            rows={[
              {
                label: t('common:dialog.stays'),
                items: status.isDefault
                  ? [
                      t('agents.remove.keepsSessions'),
                      t('agents.remove.keepsDefaultConfig', { name: status.harnessName }),
                      t('agents.remove.keepsDefaultProgram', { name: status.harnessName }),
                    ]
                  : [t('agents.remove.keepsSessions'), t('agents.remove.keepsOwnFolder')],
              },
            ]}
          />
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => onConfirm(created && trash)}>
            {t('agents.remove.button')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function TrashFallbackDialog({
  status,
  open,
  busy,
  error,
  onOpenChange,
  onDeletePermanently,
  onKeepFolderAndRemove,
}: {
  status: AgentStatus
  open: boolean
  busy: boolean
  error: string | null
  onOpenChange: (open: boolean) => void
  onDeletePermanently: () => void
  onKeepFolderAndRemove: () => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const folderPath = status.configDir?.runs
  return (
    <AlertDialog protected surface="confirm" open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent size="form">
        <AlertDialogHeader>
          <AlertDialogTitle>{t('agents.remove.trashFailedTitle')}</AlertDialogTitle>
          <AlertDialogDescription>
            {t('agents.remove.trashFailedBody', { name: status.name })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error && <DialogNote tone="danger">{error}</DialogNote>}
        {folderPath && <DialogCode>{folderPath}</DialogCode>}
        <DialogNote tone="warn">{t('agents.remove.trashFailedWarning')}</DialogNote>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="outline" disabled={busy} onClick={onKeepFolderAndRemove}>
            {t('agents.remove.keepFolderAndRemove')}
          </AlertDialogAction>
          <AlertDialogAction variant="destructive" disabled={busy} onClick={onDeletePermanently}>
            {t('agents.remove.deletePermanently')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export function RenameDialog({
  status,
  open,
  onOpenChange,
}: {
  status: AgentStatus
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { api } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const [name, setName] = useState(status.name)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const trimmed = name.trim()
  const tooLong = [...trimmed].length > AGENT_NAME_CHARS
  const valid = trimmed.length > 0 && !tooLong
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!valid || busy) return
    if (trimmed === status.name) return onOpenChange(false)
    setBusy(true)
    try {
      await api.settings.renameAgent(status.id, trimmed)
      onOpenChange(false)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) setName(status.name)
        setError(null)
        onOpenChange(next)
      }}
    >
      <SettingsDialogContent className="sm:max-w-110">
        <form className="contents" onSubmit={(event) => void submit(event)}>
          <SettingsDialogHeader title={t('agents.rename.title')} />
          <SettingsDialogBody>
            <SettingsField
              label={t('agents.add.name')}
              htmlFor="agent-rename"
              hint={
                (tooLong || error) && (
                  <span className="kettu-sd__error">
                    {tooLong ? t('agents.add.nameTooLong', { count: AGENT_NAME_CHARS }) : error}
                  </span>
                )
              }
            >
              <input
                id="agent-rename"
                value={name}
                autoFocus
                autoComplete="off"
                spellCheck={false}
                className={DIALOG_FIELD}
                aria-invalid={tooLong || error !== null || undefined}
                onFocus={(event) => event.currentTarget.select()}
                onChange={(event) => {
                  setName(event.target.value)
                  setError(null)
                }}
              />
            </SettingsField>
          </SettingsDialogBody>
          <SettingsDialogFooter>
            <DialogClose render={<SetButton size="md" variant="ghost" />}>
              {t('common:actions.cancel')}
            </DialogClose>
            <SetButton size="md" variant="primary" type="submit" disabled={!valid || busy}>
              {t('agents.rename.save')}
            </SetButton>
          </SettingsDialogFooter>
        </form>
      </SettingsDialogContent>
    </Dialog>
  )
}
