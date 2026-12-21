// "Change password…" from a row whose sign-in failed: one field, Save and check. A shared password
// changes for every server that uses it, which the dialog says.

import { useState } from 'react'
import { Alert02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  applySshLoginChange,
  formatSshDialogError,
  rollbackCreatedSshLogin,
  sshServerDisplayName,
  type ManagedSshServer,
  type SshCredentialMeta,
  type SshLoginChange,
} from '@shared/ssh-vault'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Spinner } from '@renderer/components/ui/spinner'
import { useHostScope } from '@renderer/stores/host-scope'
import { formatServerAddress } from './ssh-format'
import { defaultLoginName } from './ssh-login-draft'
import { SecretInput } from './ssh-login-fields'

export function SshPasswordDialog({
  server,
  onOpenChange,
  credentials,
  usage,
  onSaved,
}: {
  server: ManagedSshServer | null
  onOpenChange: (open: boolean) => void
  credentials: SshCredentialMeta[]
  usage: Map<string, ManagedSshServer[]>
  onSaved: (serverIds: string[]) => void
}) {
  return (
    <Dialog open={server !== null} onOpenChange={onOpenChange}>
      {server && (
        <Body
          key={server.id}
          server={server}
          credentials={credentials}
          usage={usage}
          onClose={() => onOpenChange(false)}
          onSaved={onSaved}
        />
      )}
    </Dialog>
  )
}

function Body({
  server,
  credentials,
  usage,
  onClose,
  onSaved,
}: {
  server: ManagedSshServer
  credentials: SshCredentialMeta[]
  usage: Map<string, ManagedSshServer[]>
  onClose: () => void
  onSaved: (serverIds: string[]) => void
}) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const [password, setPassword] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const cred = server.credentialId
    ? credentials.find((c) => c.id === server.credentialId)
    : undefined
  const others = cred ? (usage.get(cred.id) ?? []).filter((s) => s.id !== server.id) : []
  const name = sshServerDisplayName(server)

  const save = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    const api = scope.api.sshVault
    const input = { authType: 'managed_password' as const, password }
    // A password login changes in place (for every server sharing it); any other login is
    // replaced by a password of this server's own.
    const change: SshLoginChange =
      cred?.authType === 'managed_password'
        ? { kind: 'update', credentialId: cred.id, name: cred.name, input }
        : { kind: 'own', input, name: defaultLoginName(name, 'password', t) }
    let created: string | undefined
    try {
      const applied = await applySshLoginChange(api, change)
      created = applied.created
      if (applied.created) {
        await api.upsertServer({
          id: server.id,
          alias: server.alias,
          host: server.host,
          port: server.port,
          username: server.username,
          groups: server.groups,
          tier: server.tier,
          note: server.note,
          signIn: 'credential',
          credentialId: applied.created,
        })
      }
      onClose()
      onSaved([server.id, ...(applied.created ? [] : others.map((s) => s.id))])
    } catch (err) {
      await rollbackCreatedSshLogin(api, created)
      setError(formatSshDialogError(err))
      setSaving(false)
    }
  }

  return (
    <DialogContent showCloseButton size="confirm">
      <DialogHeader>
        <DialogTitle>{t('sshServers.passwordDialog.title', { name })}</DialogTitle>
        <DialogDescription>
          <span className="ss-addr">{formatServerAddress(server)}</span> ·{' '}
          {t('sshServers.passwordDialog.sub')}
        </DialogDescription>
      </DialogHeader>
      <form
        noValidate
        className="contents"
        onSubmit={(e) => {
          e.preventDefault()
          if (password && !saving) void save()
        }}
      >
        <div className="ss-fields">
          <label className="ss-field">
            <span>{t('sshServers.editDialog.newPassword')}</span>
            <SecretInput
              label={t('sshServers.editDialog.newPassword')}
              value={password}
              onChange={setPassword}
              autoFocus
              disabled={saving}
            />
            {others.length > 0 && cred?.authType === 'managed_password' && (
              <small className="ss-field__hint">
                {t('sshServers.passwordDialog.sharedNote', {
                  other: others.slice(0, 2).map(sshServerDisplayName).join('、'),
                })}
              </small>
            )}
          </label>
        </div>
        {error && (
          <div className="k-alert ss-form-error" data-tone="red" role="alert">
            <Icon icon={Alert02Icon} size={16} />
            <span className="k-alert__body">
              <small>{error}</small>
            </span>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" size="md" disabled={saving} onClick={onClose}>
            {t('sshServers.actions.cancel')}
          </Button>
          <Button type="submit" size="md" disabled={!password || saving}>
            {saving && <Spinner data-icon="inline-start" />}
            {t('sshServers.editDialog.saveAndCheck')}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  )
}
