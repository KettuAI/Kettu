// An agent's own API key.

import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { errorMessage } from '@renderer/lib/host'
import { clearFirstRead, readFirstOptions } from '@renderer/features/session/new-session/prepared'
import { useHostScope } from '@renderer/stores/host-scope'
import { useAction } from './agent-helpers'
import { ControlError, SetButton } from './controls'
import {
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from './settings-dialog'
import { RowFrame, RowText } from './rows'

export interface KeyValue {
  key: string
}

/** 仅支持厂商自有 API 密钥直接登录的智能体输入框。 */
export function ApiKeyFields({
  status,
  value,
  disabled,
  onChange,
}: {
  status: AgentStatus
  value: KeyValue
  disabled?: boolean
  onChange: (value: KeyValue) => void
}) {
  const { t } = useTranslation('settings')
  return (
    <div className="kettu-sd__stack">
      <input
        id="agent-key"
        type="password"
        value={value.key}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        aria-label={t('agents.key.key')}
        placeholder={t('agents.key.key')}
        className={DIALOG_MONO_FIELD}
        onChange={(event) => onChange({ key: event.target.value })}
      />
      <p className="kettu-sd__hint">
        {t(
          status.harnessId === 'codebuddy'
            ? 'agents.key.noteCodebuddy'
            : status.harnessId === 'glm'
              ? 'agents.key.noteGlm'
              : 'agents.key.noteDeepSeek',
          { command: status.cli?.command ?? '' },
        )}
      </p>
    </div>
  )
}

/** Whether Kettu handed the harness a key, and setting, replacing or clearing it. */
export function ApiKeyRow({ status }: { status: AgentStatus }) {
  const { request } = useHostScope()
  const { t } = useTranslation('settings')
  const [open, setOpen] = useState(false)
  const [act, busy, error] = useAction()
  const set = !!status.apiKey?.set
  return (
    <RowFrame
      id="api-key"
      text={
        <RowText
          name={t('agents.key.row')}
          description={
            set
              ? t('agents.key.set', { name: status.harnessName })
              : t(
                  status.apiKey?.providers
                    ? 'agents.key.notSet'
                    : status.harnessId === 'deepseek'
                      ? 'agents.key.notSetDeepSeek'
                      : status.harnessId === 'codebuddy'
                        ? 'agents.key.notSetCodebuddy'
                        : status.harnessId === 'glm'
                          ? 'agents.key.notSetGlm'
                          : 'agents.key.notSetOpenAi',
                )
          }
        />
      }
    >
      <ControlError error={error} />
      <SetButton onClick={() => setOpen(true)}>
        {t(set ? 'agents.key.replace' : 'agents.key.setButton')}
      </SetButton>
      {set && (
        <SetButton
          variant="ghost"
          disabled={busy}
          onClick={() => act(() => request('agents.clearApiKey', { agentId: status.id }))}
        >
          {t('agents.key.clear')}
        </SetButton>
      )}
      <ApiKeyDialog status={status} open={open} onOpenChange={setOpen} />
    </RowFrame>
  )
}

function ApiKeyDialog({
  status,
  open,
  onOpenChange,
}: {
  status: AgentStatus
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { hostId, request } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const [value, setValue] = useState<KeyValue>({ key: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const close = (): void => {
    onOpenChange(false)
    setValue({ key: '' })
    setError(null)
    setBusy(false)
  }
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!value.key.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      await request('agents.setApiKey', {
        agentId: status.id,
        key: value.key.trim(),
      })
      clearFirstRead(hostId, status.id)
      void readFirstOptions(hostId, status.id, true)
      close()
    } catch (e) {
      setError(errorMessage(e))
      setBusy(false)
    }
  }
  return (
    <Dialog
      protected
      surface="secret-entry"
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
    >
      <SettingsDialogContent>
        <form className="contents" onSubmit={(event) => void submit(event)}>
          <SettingsDialogHeader title={t('agents.key.title', { name: status.name })}>
            {status.isDefault &&
              (status.cli?.command
                ? t('agents.key.defaultWarning', {
                    name: status.harnessName,
                    command: status.cli.command,
                  })
                : t('agents.key.defaultWarningShared', { name: status.harnessName }))}
          </SettingsDialogHeader>
          <SettingsDialogBody>
            <ApiKeyFields status={status} value={value} onChange={setValue} />
            {error && <p className="kettu-sd__error">{error}</p>}
          </SettingsDialogBody>
          <SettingsDialogFooter>
            <DialogClose render={<SetButton size="md" variant="ghost" />}>
              {t('common:actions.cancel')}
            </DialogClose>
            <SetButton
              size="md"
              variant="primary"
              type="submit"
              loading={busy}
              disabled={!value.key.trim() && !busy}
            >
              {t('agents.key.save')}
            </SetButton>
          </SettingsDialogFooter>
        </form>
      </SettingsDialogContent>
    </Dialog>
  )
}
