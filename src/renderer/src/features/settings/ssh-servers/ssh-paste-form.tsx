// "Add several": one server per line, parsed as the user types, sharing one login saved once.
// The servers are saved first and checked on their rows, where first-contact host keys are
// confirmed.

import { useMemo, useState } from 'react'
import { Alert02Icon, ArrowLeft01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  applySshLoginChange,
  formatSshDialogError,
  parseSshPasteList,
  remainingSshPasteList,
  rollbackCreatedSshLogin,
  sshServerDisplayName,
  type ManagedSshServer,
  type SshLoginChange,
} from '@shared/ssh-vault'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import { DialogFooter } from '@renderer/components/ui/dialog'
import { Spinner } from '@renderer/components/ui/spinner'
import { useHostScope } from '@renderer/stores/host-scope'
import type { SshAddedServer } from './ssh-add-dialog'
import {
  loginDraftInput,
  loginDraftReady,
  loginUsersText,
  type SshLoginDraft,
} from './ssh-login-draft'
import {
  SavedLoginMenu,
  SharedLoginBox,
  SshLoginFields,
  type SavedLoginOption,
} from './ssh-login-fields'

export function SshPasteForm({
  text,
  onTextChange,
  login,
  onLoginChange,
  servers,
  savedOptions,
  onDeleteSavedLogin,
  onBack,
  onCancel,
  onAdded,
}: {
  text: string
  onTextChange: (text: string) => void
  login: SshLoginDraft
  onLoginChange: (login: SshLoginDraft) => void
  servers: ManagedSshServer[]
  savedOptions: SavedLoginOption[]
  onDeleteSavedLogin: (id: string) => void
  onBack: () => void
  onCancel: () => void
  /** `remaining` is the text of the lines still to fix; empty when all were added. */
  onAdded: (added: SshAddedServer[], remaining: string) => void
}) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const lines = useMemo(() => parseSshPasteList(text, servers), [text, servers])
  const ready = lines.filter((l) => l.status === 'ready')
  const readyUsers = new Set(ready.map((l) => l.username))
  const sharedUser = readyUsers.size === 1 ? (ready[0]?.username ?? '') : ''
  const saved = login.savedId ? savedOptions.find((o) => o.cred.id === login.savedId) : undefined
  const effectiveLogin = login.savedId && !saved ? { ...login, savedId: null } : login
  const canSubmit = !saving && ready.length > 0 && loginDraftReady(effectiveLogin)

  const submit = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    const api = scope.api.sshVault
    const input = loginDraftInput(effectiveLogin)
    const first = ready[0]!
    const change: SshLoginChange = effectiveLogin.savedId
      ? { kind: 'saved', credentialId: effectiveLogin.savedId }
      : input
        ? {
            kind: 'own',
            input,
            name: t('sshServers.paste.loginName', {
              name: first.name || first.host,
              count: ready.length,
            }),
          }
        : { kind: 'keep' }
    let created: string | undefined
    const added: SshAddedServer[] = []
    const failed = new Map<number, string>()
    try {
      const applied = await applySshLoginChange(api, change)
      created = applied.created
      for (const line of ready) {
        try {
          const server = await api.upsertServer({
            ...(line.name ? { name: line.name } : {}),
            host: line.host!,
            port: line.port!,
            username: line.username!,
            tier: 'standard',
            source: 'manual',
            signIn: 'credential',
            credentialId: applied.credentialId ?? null,
          })
          added.push({ id: server.id, name: line.name || sshServerDisplayName(server) })
        } catch (lineError) {
          failed.set(line.line, formatSshDialogError(lineError))
        }
      }
    } catch (loginError) {
      setSaving(false)
      setError(formatSshDialogError(loginError))
      return
    }
    if (added.length === 0) {
      await rollbackCreatedSshLogin(api, created)
      setSaving(false)
      setError([...failed].map(([line, message]) => `${line}: ${message}`).join('\n'))
      return
    }
    const remaining = remainingSshPasteList(text, lines, failed)
    setSaving(false)
    setError(remaining.errors.join('\n') || null)
    // The login is saved by now, so trying the rest again uses it instead of saving another.
    if (remaining.text && created) onLoginChange({ ...login, savedId: created })
    onAdded(added, remaining.text)
  }

  return (
    <>
      <div className="ss-fields">
        <div className="ss-paste-head">
          <b>{t('sshServers.paste.title')}</b>
          <button type="button" className="ss-link" onClick={onBack} disabled={saving}>
            <Icon icon={ArrowLeft01Icon} size={13} />
            {t('sshServers.paste.back')}
          </button>
        </div>
        <label className="ss-field">
          <textarea
            value={text}
            autoFocus
            rows={6}
            spellCheck={false}
            disabled={saving}
            aria-label={t('sshServers.paste.title')}
            placeholder={t('sshServers.paste.placeholder')}
            onChange={(e) => {
              setError(null)
              onTextChange(e.target.value)
            }}
            className="ss-textarea font-mono"
          />
          <small className="ss-field__hint">{t('sshServers.paste.hint')}</small>
        </label>
        {lines.length > 0 && (
          <ul className="ss-paste-list" aria-live="polite">
            {lines.map((line) => (
              <li key={line.line} data-status={line.status}>
                <span className="ss-paste-list__what">
                  {line.name && <b>{line.name}</b>}
                  {line.host && (
                    <span className="ss-addr">
                      {line.username}@{line.host}
                      {line.port !== 22 ? `:${line.port}` : ''}
                    </span>
                  )}
                </span>
                <span className="ss-paste-list__state">
                  {line.status === 'ready'
                    ? t('sshServers.paste.ready')
                    : line.status === 'missing_address'
                      ? t('sshServers.paste.missing', { line: line.line })
                      : line.status === 'invalid'
                        ? t('sshServers.paste.invalid', { line: line.line })
                        : line.status === 'name_taken'
                          ? t('sshServers.addDialog.nameTaken', { name: line.name })
                          : t('sshServers.paste.duplicate', { name: line.duplicateOf })}
                </span>
              </li>
            ))}
          </ul>
        )}
        <div className="ss-field">
          <span className="ss-field__head">
            <span>{t('sshServers.paste.howSignIn', { count: ready.length })}</span>
            {!effectiveLogin.savedId && (
              <SavedLoginMenu
                options={savedOptions}
                disabled={saving}
                onPick={(savedId) => onLoginChange({ ...login, savedId })}
                onDelete={onDeleteSavedLogin}
              />
            )}
          </span>
          {saved ? (
            <SharedLoginBox title={saved.cred.name} sub={loginUsersText(saved.users, t)}>
              <button
                type="button"
                className="ss-link"
                aria-label={t('sshServers.addDialog.typeOwn')}
                title={t('sshServers.addDialog.typeOwn')}
                onClick={() => onLoginChange({ ...login, savedId: null })}
              >
                ×
              </button>
            </SharedLoginBox>
          ) : (
            <SshLoginFields
              draft={effectiveLogin}
              onChange={onLoginChange}
              username={sharedUser}
              disabled={saving}
            />
          )}
        </div>
      </div>
      {error && (
        <div className="k-alert ss-form-error" data-tone="red" role="alert">
          <Icon icon={Alert02Icon} size={16} />
          <span className="k-alert__body">
            <small className="whitespace-pre-line">{error}</small>
          </span>
        </div>
      )}
      <DialogFooter className="ss-dialog-footer">
        <span className="ss-foot-note">{t('sshServers.paste.foot')}</span>
        <span className="ss-dialog-btns">
          <Button type="button" variant="outline" size="md" disabled={saving} onClick={onCancel}>
            {t('sshServers.actions.cancel')}
          </Button>
          <Button type="button" size="md" disabled={!canSubmit} onClick={() => void submit()}>
            {saving && <Spinner data-icon="inline-start" />}
            {t('sshServers.paste.submit', { count: ready.length })}
          </Button>
        </span>
      </DialogFooter>
    </>
  )
}
