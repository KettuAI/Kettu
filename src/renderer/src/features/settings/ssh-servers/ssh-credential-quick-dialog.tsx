// Quick credential dialog launched from a server row's "Sign in with..." menu or Edit dialog.
// Prefills Name with the server alias and User from the server, saves the credential, binds it
// to the server, and immediately triggers a connection check.

import { useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { Alert02Icon, SquareLock02Icon, Upload01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  formatSshDialogError,
  isConfigSshServer,
  isSameQuickSshCredentialInput,
  isValidSshUsername,
  saveAndBindQuickSshCredential,
  type ManagedSshServer,
  type SavedQuickSshCredential,
  type SshCredentialUpsertInput,
} from '@shared/ssh-vault'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { isMac } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { SetButton } from '../controls'
import { formatServerAddress } from './ssh-format'
import './ssh-servers.css'

export type SshQuickCredentialKind = 'password' | 'key'

interface QuickCredentialSubmitError {
  phase: 'validation' | 'credential' | 'bind'
  message: string
}

export function SshCredentialQuickDialog({
  open,
  kind,
  server,
  plainTextSecrets,
  onOpenChange,
  onSaved,
}: {
  open: boolean
  kind: SshQuickCredentialKind
  server: ManagedSshServer | null
  plainTextSecrets: boolean
  onOpenChange: (open: boolean) => void
  onSaved: (serverId: string, credentialId: string) => void
}) {
  const { hostId } = useHostScope()
  return (
    <Dialog
      protected
      surface="secret-entry"
      open={open && server !== null}
      onOpenChange={onOpenChange}
    >
      {open && server && (
        <SshCredentialQuickDialogBody
          key={`${hostId ?? 'local'}:${server.id}:${kind}`}
          kind={kind}
          server={server}
          plainTextSecrets={plainTextSecrets}
          onOpenChange={onOpenChange}
          onSaved={onSaved}
        />
      )}
    </Dialog>
  )
}

function SshCredentialQuickDialogBody({
  kind,
  server,
  plainTextSecrets,
  onOpenChange,
  onSaved,
}: {
  kind: SshQuickCredentialKind
  server: ManagedSshServer
  plainTextSecrets: boolean
  onOpenChange: (open: boolean) => void
  onSaved: (serverId: string, credentialId: string) => void
}) {
  const { t } = useTranslation('settings')
  const { api, hostId } = useHostScope()
  const fromConfig = isConfigSshServer(server)

  const [name, setName] = useState(server.alias)
  const [username, setUsername] = useState(server.username)
  const [password, setPassword] = useState('')
  const [privateKey, setPrivateKey] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [saving, setSaving] = useState(false)
  const [savedCredential, setSavedCredential] = useState<SavedQuickSshCredential | null>(null)
  const [submitError, setSubmitError] = useState<QuickCredentialSubmitError | null>(null)
  const savingRef = useRef(false)
  const savedCredentialRef = useRef<SavedQuickSshCredential | null>(null)

  const handleFileImport = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0]
    if (!file) return
    if (file.size > 64 * 1024) {
      setSubmitError({ phase: 'validation', message: t('sshServers.credentials.keyTooLarge') })
      event.target.value = ''
      return
    }
    setSubmitError(null)
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setPrivateKey(reader.result)
      }
    }
    reader.readAsText(file)
    event.target.value = ''
  }

  const canSubmit =
    !saving &&
    name.trim().length > 0 &&
    (fromConfig || username.trim().length > 0) &&
    (kind === 'password' ? password.length > 0 : privateKey.trim().length > 0)

  const currentCredentialInput: SshCredentialUpsertInput =
    kind === 'password'
      ? {
          name: name.trim(),
          authType: 'managed_password',
          password,
        }
      : {
          name: name.trim(),
          authType: 'managed_key',
          privateKey: privateKey.trim(),
          ...(passphrase ? { passphrase } : {}),
        }

  const credentialChangedAfterSave =
    savedCredential !== null &&
    !isSameQuickSshCredentialInput(savedCredential.input, currentCredentialInput)

  const handleSubmit = async (event?: FormEvent): Promise<void> => {
    event?.preventDefault()
    if (!canSubmit || savingRef.current) return
    const nextUsername = fromConfig ? server.username : username.trim()
    if (!fromConfig && !isValidSshUsername(nextUsername)) {
      setSubmitError({
        phase: 'validation',
        message: t('sshServers.validation.invalidUsername'),
      })
      return
    }
    setSubmitError(null)
    savingRef.current = true
    setSaving(true)
    try {
      const result = await saveAndBindQuickSshCredential({
        api: api.sshVault,
        credentialInput: currentCredentialInput,
        serverInput: {
          id: server.id,
          alias: server.alias,
          host: server.host,
          port: server.port,
          username: nextUsername,
          groups: server.groups,
          tier: server.tier,
          jumpServerId: server.jumpServerId,
          proxyJump: server.proxyJump,
          configFile: server.configFile,
          source: server.source,
          note: server.note,
        },
        savedCredential: savedCredentialRef.current,
        onCredentialSaved: (saved) => {
          savedCredentialRef.current = saved
          setSavedCredential(saved)
        },
      })
      if (result.ok) {
        onOpenChange(false)
        onSaved(result.server.id, result.credentialId)
        return
      }
      savedCredentialRef.current = result.savedCredential
      setSavedCredential(result.savedCredential)
      setSubmitError({
        phase: result.phase,
        message: formatSshDialogError(result.error),
      })
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const address = formatServerAddress(server)
  const subtitle = fromConfig ? t('sshServers.quickCred.subtitleConfig', { address }) : address
  const keepNote = savedCredential
    ? credentialChangedAfterSave
      ? t('sshServers.quickCred.savedUpdateNote', { name: savedCredential.name })
      : t('sshServers.quickCred.savedReuseNote', { name: savedCredential.name })
    : plainTextSecrets
      ? t('sshServers.quickCred.keepFile')
      : isMac && hostId === null
        ? t('sshServers.quickCred.keepMacKeychain')
        : t('sshServers.quickCred.keepKeychain')

  const errorTitle =
    submitError?.phase === 'bind' && savedCredential
      ? t('sshServers.quickCred.bindFailedTitle', { name: savedCredential.name })
      : submitError?.phase === 'credential'
        ? savedCredential
          ? t('sshServers.quickCred.updateFailedTitle', { name: savedCredential.name })
          : t('sshServers.quickCred.saveFailedTitle')
        : null

  const submitLabel = savedCredential
    ? credentialChangedAfterSave
      ? t('sshServers.quickCred.updateAndBind')
      : t('sshServers.quickCred.retryBindAndCheck')
    : t('sshServers.quickCred.saveAndCheck')

  const inputClass =
    'h-(--button-height) w-full min-w-0 rounded-lg border border-input bg-card px-2.75 py-1 text-control shadow-field outline-none focus:border-(--control-on) focus:shadow-[0_0_0_3px_var(--control-on-tint)] disabled:opacity-60'

  return (
    <DialogContent className={kind === 'password' ? 'sm:max-w-[440px]' : 'sm:max-w-[480px]'}>
      <form onSubmit={(e) => void handleSubmit(e)} className="grid gap-4">
        <DialogHeader>
          <DialogTitle>
            {kind === 'password'
              ? t('sshServers.quickCred.passwordTitle', { alias: server.alias })
              : t('sshServers.quickCred.keyTitle', { alias: server.alias })}
          </DialogTitle>
          <DialogDescription>{subtitle}</DialogDescription>
        </DialogHeader>

        <div className="ss-fields">
          <label className="ss-field">
            <span>{t('sshServers.quickCred.name')}</span>
            <input
              type="text"
              value={name}
              onChange={(e) => {
                setName(e.target.value)
                if (submitError) setSubmitError(null)
              }}
              className={inputClass}
              disabled={saving}
            />
          </label>

          <label className="ss-field">
            <span>{t('sshServers.quickCred.user')}</span>
            <input
              type="text"
              value={username}
              onChange={(e) => {
                setUsername(e.target.value)
                if (submitError) setSubmitError(null)
              }}
              className={inputClass}
              disabled={fromConfig || saving}
            />
          </label>

          {kind === 'password' ? (
            <label className="ss-field">
              <span>{t('sshServers.quickCred.password')}</span>
              <input
                type="password"
                autoFocus
                autoComplete="current-password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value)
                  if (submitError) setSubmitError(null)
                }}
                className={inputClass}
                disabled={saving}
              />
            </label>
          ) : (
            <>
              <div className="ss-field">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12.5px] font-medium text-foreground">
                    {t('sshServers.credentials.pemLabel')}
                  </span>
                  <label className="ss-link inline-flex items-center gap-1">
                    <Icon icon={Upload01Icon} size={13} />
                    <span>{t('sshServers.credentials.importFile')}</span>
                    <input
                      type="file"
                      className="sr-only"
                      onChange={handleFileImport}
                      disabled={saving}
                    />
                  </label>
                </div>
                <textarea
                  rows={4}
                  autoFocus
                  value={privateKey}
                  onChange={(e) => {
                    setPrivateKey(e.target.value)
                    if (submitError) setSubmitError(null)
                  }}
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                  disabled={saving}
                  className="w-full min-w-0 rounded-lg border border-input bg-card p-2.5 font-mono text-[11.5px] text-foreground shadow-field outline-none focus:border-(--control-on) focus:shadow-[0_0_0_3px_var(--control-on-tint)]"
                />
              </div>
              <label className="ss-field">
                <span>{t('sshServers.credentials.passphraseLabel')}</span>
                <input
                  type="password"
                  value={passphrase}
                  onChange={(e) => {
                    setPassphrase(e.target.value)
                    if (submitError) setSubmitError(null)
                  }}
                  placeholder={t('sshServers.credentials.optional')}
                  className={inputClass}
                  disabled={saving}
                />
              </label>
            </>
          )}
        </div>

        <p className="ss-keep">
          <Icon icon={SquareLock02Icon} size={14} />
          <span>{keepNote}</span>
        </p>

        {submitError && (
          <div className="k-alert ss-form-error" data-tone="red" role="alert">
            <Icon icon={Alert02Icon} size={16} />
            <span className="k-alert__body">
              {errorTitle && <b>{errorTitle}</b>}
              {submitError.message && <small>{submitError.message}</small>}
            </span>
          </div>
        )}

        <div className="ss-dialog-footer">
          <div className="ss-dialog-btns">
            <SetButton
              type="button"
              variant="secondary"
              size="md"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              {t('sshServers.actions.cancel')}
            </SetButton>
            <SetButton
              type="submit"
              variant="primary"
              size="md"
              loading={saving}
              disabled={!canSubmit}
            >
              {submitLabel}
            </SetButton>
          </div>
        </div>
      </form>
    </DialogContent>
  )
}
