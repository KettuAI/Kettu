// Edit a server: the Add dialog's fields, filled in. A login shared with other servers reads
// "Same password as X" with Change password… (changes it for all) and Use its own (forks it).
// Servers from ~/.ssh/config keep their address in the config and only change the display name,
// the sign-in method and the options here. Saving checks the server again.

import { useMemo, useRef, useState } from 'react'
import { Alert02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  applySshLoginChange,
  findDuplicateSshServer,
  findSshServerNameConflict,
  formatSshDialogError,
  hasSshAddressScheme,
  isConfigSshServer,
  isValidSshHost,
  isValidSshPort,
  isValidSshUsername,
  normalizeSshServerName,
  rollbackCreatedSshLogin,
  serverSignInMode,
  sshServerDisplayName,
  type ManagedSshServer,
  type SshCredentialMeta,
  type SshLoginChange,
  type SshServerUpsertInput,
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
import { CopyAction } from '../controls'
import { SshDeleteConfirm } from './ssh-delete-confirm'
import {
  displayConfigPath,
  formatCheckedAgo,
  formatCredentialOriginSummary,
  formatHostKeyTrustHint,
  formatServerAddress,
  shortHostKeyAlgo,
} from './ssh-format'
import {
  defaultLoginName,
  emptyLoginDraft,
  loginDraftInput,
  loginDraftReady,
  loginMethodOf,
  SSH_INPUT_CLASS,
  type SshLoginDraft,
} from './ssh-login-draft'
import {
  SavedLoginMenu,
  SecretInput,
  SharedLoginBox,
  SshLoginFields,
  type SavedLoginOption,
} from './ssh-login-fields'
import { SshMoreOptions } from './ssh-more-options'
import './ssh-servers.css'

export function SshEditDialog({
  server,
  onOpenChange,
  servers,
  credentials,
  usage,
  allGroups,
  onSaved,
  onDelete,
  onDeleteSavedLogin,
}: {
  server: ManagedSshServer | null
  onOpenChange: (open: boolean) => void
  servers: ManagedSshServer[]
  credentials: SshCredentialMeta[]
  usage: Map<string, ManagedSshServer[]>
  allGroups: string[]
  onSaved: (serverIds: string[]) => void
  onDelete: (server: ManagedSshServer) => void
  onDeleteSavedLogin: (id: string) => void
}) {
  return (
    <Dialog open={server !== null} onOpenChange={onOpenChange}>
      {server && (
        <SshEditDialogBody
          key={server.id}
          server={server}
          onClose={() => onOpenChange(false)}
          servers={servers}
          credentials={credentials}
          usage={usage}
          allGroups={allGroups}
          onSaved={onSaved}
          onDelete={onDelete}
          onDeleteSavedLogin={onDeleteSavedLogin}
        />
      )}
    </Dialog>
  )
}

/** How the login section stands: as it is, its shared password being changed, or its own. */
type LoginMode = 'current' | 'changeShared' | 'own'

function draftFromCred(cred: SshCredentialMeta | undefined, fromConfig: boolean): SshLoginDraft {
  if (!cred) return emptyLoginDraft(fromConfig ? 'ssh_config' : 'password')
  const draft = emptyLoginDraft(loginMethodOf(cred))
  if (cred.authType === 'key_file' && cred.keyFilePath) {
    draft.keyPath = cred.keyFilePath
    draft.keyEncrypted = false
  }
  if (cred.authType === 'managed_key') draft.keySource = 'text'
  if (cred.authType === 'ssh_agent') {
    draft.agentProvider = cred.agentProvider ?? 'system'
    draft.agentSocket = cred.agentSocketPath ?? ''
  }
  return draft
}

function SshEditDialogBody({
  server,
  onClose,
  servers,
  credentials,
  usage,
  allGroups,
  onSaved,
  onDelete,
  onDeleteSavedLogin,
}: {
  server: ManagedSshServer
  onClose: () => void
  servers: ManagedSshServer[]
  credentials: SshCredentialMeta[]
  usage: Map<string, ManagedSshServer[]>
  allGroups: string[]
  onSaved: (serverIds: string[]) => void
  onDelete: (server: ManagedSshServer) => void
  onDeleteSavedLogin: (id: string) => void
}) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const fromConfig = isConfigSshServer(server)
  const configSignIn = serverSignInMode(server) === 'ssh_config'
  const currentCred =
    !configSignIn && server.credentialId
      ? credentials.find((c) => c.id === server.credentialId)
      : undefined
  const others = currentCred
    ? (usage.get(currentCred.id) ?? []).filter((s) => s.id !== server.id)
    : []
  const shared = others.length > 0
  const othersText = others.slice(0, 2).map(sshServerDisplayName).join('、')

  const [address, setAddress] = useState(server.host)
  const [port, setPort] = useState(String(server.port))
  const [username, setUsername] = useState(server.username)
  const [name, setName] = useState(server.name ?? '')
  const [loginMode, setLoginMode] = useState<LoginMode>('current')
  const initialDraft = useMemo(
    () => (configSignIn ? emptyLoginDraft('ssh_config') : draftFromCred(currentCred, fromConfig)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )
  const [login, setLogin] = useState<SshLoginDraft>(initialDraft)
  const [newPassword, setNewPassword] = useState('')
  const [jumpServerId, setJumpServerId] = useState(server.jumpServerId ?? '')
  const [group, setGroup] = useState(server.groups[0] ?? '')
  const [production, setProduction] = useState(server.tier === 'production')
  const nonDefault = Boolean(
    server.jumpServerId || server.groups[0] || server.tier === 'production',
  )
  const [moreOpen, setMoreOpen] = useState(nonDefault)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const newPasswordRef = useRef<HTMLInputElement>(null)
  const [now] = useState(() => Date.now())

  const trimmedName = normalizeSshServerName(name)
  const nameTaken = findSshServerNameConflict(servers, trimmedName || server.alias, server.id)
  // Two servers may already share a name: that is pointed out, and blocks no other change.
  const nameKept = trimmedName === normalizeSshServerName(server.name)
  const portNum = Number(port)
  const host = address.trim()
  const user = username.trim()
  const addressOk =
    fromConfig || (isValidSshHost(host) && isValidSshPort(portNum) && isValidSshUsername(user))
  const duplicate =
    !fromConfig && addressOk
      ? findDuplicateSshServer(servers, { host, port: portNum, username: user }, server.id)
      : undefined

  const savedOptions: SavedLoginOption[] = credentials
    .filter((c) => c.id !== currentCred?.id)
    .map((cred) => ({ cred, users: usage.get(cred.id) ?? [] }))

  // What the login section asks for, decided when saving.
  const loginChange = (): SshLoginChange | 'invalid' => {
    const displayName = trimmedName || server.alias
    if (loginMode === 'changeShared') {
      if (!newPassword || !currentCred) return 'invalid'
      return {
        kind: 'update',
        credentialId: currentCred.id,
        name: currentCred.name,
        input: { authType: 'managed_password', password: newPassword },
      }
    }
    if (login.savedId) {
      return login.savedId === server.credentialId
        ? { kind: 'keep' }
        : { kind: 'saved', credentialId: login.savedId }
    }
    if (login.method === 'ssh_config') return { kind: 'keep' }
    if (loginMode === 'own') {
      const input = loginDraftInput(login)
      if (!input || !loginDraftReady(login)) return 'invalid'
      return { kind: 'own', input, name: defaultLoginName(displayName, login.method, t) }
    }
    if (shared) return { kind: 'keep' }
    // The server's own login, or none yet: a method or value typed replaces it in place.
    const methodSame = currentCred && loginMethodOf(currentCred) === login.method && !configSignIn
    const unchanged =
      methodSame &&
      login.password === '' &&
      login.passphrase === '' &&
      (login.method !== 'key' ||
        (login.keySource === 'file'
          ? login.keyPath === (currentCred?.keyFilePath ?? '')
          : login.keyText.trim() === '')) &&
      (login.method !== 'agent' ||
        (login.agentProvider === (currentCred?.agentProvider ?? 'system') &&
          login.agentSocket === (currentCred?.agentSocketPath ?? '')))
    if (unchanged) return { kind: 'keep' }
    const input = loginDraftInput(login)
    if (!input || !loginDraftReady(login)) {
      // Nothing typed for a server without a login leaves it as it is.
      return !currentCred || methodSame ? { kind: 'keep' } : 'invalid'
    }
    if (currentCred && currentCred.authType === input.authType) {
      return { kind: 'update', credentialId: currentCred.id, name: currentCred.name, input }
    }
    return {
      kind: 'own',
      input,
      name: currentCred?.name || defaultLoginName(displayName, login.method, t),
    }
  }

  const change = loginChange()
  const canSave =
    !saving && addressOk && !duplicate && (!nameTaken || nameKept) && change !== 'invalid'

  const save = async (): Promise<void> => {
    if (change === 'invalid') return
    setSaving(true)
    setError(null)
    const api = scope.api.sshVault
    let created: string | undefined
    try {
      const applied = await applySshLoginChange(api, change)
      created = applied.created
      const toConfig = fromConfig && login.method === 'ssh_config' && !login.savedId
      const input: SshServerUpsertInput = {
        id: server.id,
        alias: server.alias,
        name: trimmedName || null,
        host: fromConfig ? server.host : host,
        port: fromConfig ? server.port : portNum,
        username: fromConfig ? server.username : user,
        groups: group ? [group, ...server.groups.slice(1).filter((g) => g !== group)] : [],
        tier: production ? 'production' : 'standard',
        jumpServerId: jumpServerId || null,
        note: server.note,
        ...(toConfig
          ? { signIn: 'ssh_config' as const, credentialId: null }
          : applied.credentialId
            ? { signIn: 'credential' as const, credentialId: applied.credentialId }
            : {}),
      }
      const saved = await api.upsertServer(input)
      onClose()
      const sharing = change.kind === 'update' ? (usage.get(change.credentialId) ?? []) : []
      onSaved([saved.id, ...sharing.map((s) => s.id)])
    } catch (err) {
      await rollbackCreatedSshLogin(api, created)
      setError(formatSshDialogError(err))
      setSaving(false)
    }
  }

  const subtitle = [
    server.remoteOsLabel,
    server.lastCheck?.checkedAt
      ? t('sshServers.editDialog.checked', {
          when: formatCheckedAgo(server.lastCheck.checkedAt, now, t),
        })
      : t('sshServers.status.unchecked'),
  ]
    .filter(Boolean)
    .join(' · ')

  const methods: SshLoginDraft['method'][] = fromConfig
    ? ['ssh_config', 'password', 'key']
    : ['password', 'key', 'agent']

  const loginSection = (() => {
    if (loginMode === 'changeShared') {
      return (
        <>
          <SecretInput
            label={t('sshServers.editDialog.newPassword')}
            value={newPassword}
            onChange={setNewPassword}
            placeholder={t('sshServers.editDialog.newPassword')}
            autoFocus
            inputRef={newPasswordRef}
            disabled={saving}
          />
          <small className="ss-field__hint">
            {t('sshServers.editDialog.bothChange', {
              a: sshServerDisplayName(server),
              b: othersText,
            })}{' '}
            <button type="button" className="ss-link" onClick={() => setLoginMode('own')}>
              {t('sshServers.editDialog.useOwn')}
            </button>
            {' · '}
            <button
              type="button"
              className="ss-link"
              onClick={() => {
                setNewPassword('')
                setLoginMode('current')
              }}
            >
              {t('sshServers.editDialog.keepIt')}
            </button>
          </small>
        </>
      )
    }
    if (login.savedId) {
      const users = usage.get(login.savedId) ?? []
      return (
        <SharedLoginBox
          title={t('sshServers.addDialog.sameAs', {
            name: users.map(sshServerDisplayName)[0] ?? '',
          })}
          sub={t('sshServers.addDialog.sameAsSub', {
            name: users.map(sshServerDisplayName).join('、'),
          })}
        >
          <button
            type="button"
            className="ss-link"
            aria-label={t('sshServers.addDialog.typeOwn')}
            title={t('sshServers.addDialog.typeOwn')}
            onClick={() => setLogin({ ...login, savedId: null })}
          >
            ×
          </button>
        </SharedLoginBox>
      )
    }
    if (shared && loginMode === 'current' && currentCred) {
      const word =
        currentCred.authType === 'managed_password'
          ? t('sshServers.editDialog.sharedPassword', { name: othersText })
          : t('sshServers.editDialog.sharedKey', { name: othersText })
      return (
        <SharedLoginBox
          title={word}
          sub={t('sshServers.editDialog.sharedSub', { name: othersText })}
        >
          {currentCred.authType === 'managed_password' && (
            <button
              type="button"
              className="ss-link"
              disabled={saving}
              onClick={() => {
                setLoginMode('changeShared')
                window.setTimeout(() => newPasswordRef.current?.focus(), 0)
              }}
            >
              {t('sshServers.editDialog.changePassword')}
            </button>
          )}
          <button
            type="button"
            className="ss-link"
            disabled={saving}
            onClick={() => {
              setLogin(emptyLoginDraft(loginMethodOf(currentCred)))
              setLoginMode('own')
            }}
          >
            {t('sshServers.editDialog.useOwn')}
          </button>
        </SharedLoginBox>
      )
    }
    return (
      <>
        {!currentCred && server.syncCredentialIssue && loginMode === 'current' && (
          <div className="k-alert" data-tone="amber" role="status">
            <Icon icon={Alert02Icon} size={16} />
            <span className="k-alert__body">
              <small>
                {server.syncCredentialIssue === 'waiting_credential'
                  ? t('sshServers.fix.waitingCredentialSync', {
                      alias: sshServerDisplayName(server),
                    })
                  : t('sshServers.fix.credentialSourceConflict', {
                      alias: sshServerDisplayName(server),
                    })}
              </small>
            </span>
          </div>
        )}
        <SshLoginFields
          draft={login}
          onChange={setLogin}
          username={fromConfig ? server.username : user}
          methods={methods}
          disabled={saving}
          hideHint={Boolean(currentCred) && loginMode === 'current'}
          autoFocusSecret={loginMode === 'own'}
        />
        {currentCred && loginMode === 'current' && (
          <>
            <small className="ss-field__hint">
              {formatCredentialOriginSummary(currentCred, t)}
            </small>
            {currentCred.keyFingerprint && (
              <div className="ss-fp ss-fp--form">
                <span className="ss-fp__algo">{shortHostKeyAlgo(currentCred.keyAlgorithm)}</span>
                <code data-selectable="" title={currentCred.keyFingerprint}>
                  {currentCred.keyFingerprint}
                </code>
                <CopyAction
                  text={currentCred.keyFingerprint}
                  label={t('sshServers.actions.copy')}
                />
              </div>
            )}
          </>
        )}
        {currentCred &&
          loginMode === 'current' &&
          login.method === 'password' &&
          loginMethodOf(currentCred) === 'password' && (
            <small className="ss-field__hint">{t('sshServers.editDialog.passwordKeep')}</small>
          )}
      </>
    )
  })()

  return (
    <DialogContent showCloseButton>
      <DialogHeader>
        <DialogTitle>
          {t('sshServers.editDialog.title', { name: sshServerDisplayName(server) })}
        </DialogTitle>
        <DialogDescription>{subtitle}</DialogDescription>
      </DialogHeader>
      <form
        noValidate
        className="contents"
        onSubmit={(e) => {
          e.preventDefault()
          if (canSave) void save()
        }}
      >
        <div className="ss-fields">
          {fromConfig ? (
            <div className="ss-field">
              <span>{t('sshServers.addDialog.address')}</span>
              <div className="ss-ro">
                <span className="ss-ro__l">
                  <span className="ss-addr">{formatServerAddress(server, true)}</span>
                </span>
                {!scope.hostId && (
                  <button
                    type="button"
                    className="ss-link"
                    onClick={() => void scope.api.sshVault.openConfig(server.id).catch(() => {})}
                  >
                    {t('sshServers.editDialog.openConfig')}
                  </button>
                )}
              </div>
              <small className="ss-field__hint">
                {t('sshServers.editDialog.configHint', {
                  alias: server.alias,
                  path: displayConfigPath(server.configFile),
                })}
              </small>
            </div>
          ) : (
            <>
              <div className="ss-addr-row">
                <label className="ss-field">
                  <span>{t('sshServers.addDialog.address')}</span>
                  <input
                    type="text"
                    value={address}
                    disabled={saving}
                    spellCheck={false}
                    aria-invalid={!isValidSshHost(host) || undefined}
                    onChange={(e) => setAddress(e.target.value)}
                    className={`${SSH_INPUT_CLASS} font-mono`}
                  />
                </label>
                <label className="ss-field ss-field--port">
                  <span>{t('sshServers.addDialog.port')}</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={port}
                    disabled={saving}
                    aria-invalid={!isValidSshPort(portNum) || undefined}
                    onChange={(e) => setPort(e.target.value.replace(/[^\d]/g, '').slice(0, 5))}
                    className={`${SSH_INPUT_CLASS} font-mono tabular-nums`}
                  />
                </label>
              </div>
              {hasSshAddressScheme(host) ? (
                <small className="ss-field__error" role="alert">
                  {t('sshServers.addDialog.schemeAddress')}
                </small>
              ) : host !== '' && !isValidSshHost(host) ? (
                <small className="ss-field__error" role="alert">
                  {t('sshServers.addDialog.invalidAddress')}
                </small>
              ) : duplicate ? (
                <small className="ss-field__error" role="alert">
                  {t('sshServers.addDialog.duplicate', { name: sshServerDisplayName(duplicate) })}
                </small>
              ) : null}
              <label className="ss-field">
                <span>{t('sshServers.addDialog.username')}</span>
                <input
                  type="text"
                  value={username}
                  disabled={saving}
                  spellCheck={false}
                  aria-invalid={!isValidSshUsername(user) || undefined}
                  onChange={(e) => setUsername(e.target.value)}
                  className={`${SSH_INPUT_CLASS} font-mono`}
                />
              </label>
            </>
          )}

          <div className="ss-field">
            <span className="ss-field__head">
              <span>{t('sshServers.addDialog.signIn')}</span>
              {loginMode !== 'changeShared' && !login.savedId && (
                <SavedLoginMenu
                  options={savedOptions}
                  disabled={saving}
                  onPick={(savedId) => {
                    setLogin({ ...login, savedId })
                    setLoginMode('current')
                  }}
                  onDelete={onDeleteSavedLogin}
                />
              )}
            </span>
            {loginSection}
          </div>

          <label className="ss-field">
            <span>
              {t('sshServers.addDialog.name')}{' '}
              <small className="ss-optional">{t('sshServers.addDialog.optional')}</small>
            </span>
            <input
              type="text"
              value={name}
              disabled={saving}
              maxLength={80}
              placeholder={fromConfig ? server.alias : t('sshServers.addDialog.namePlaceholder')}
              aria-invalid={Boolean(nameTaken) || undefined}
              onChange={(e) => setName(e.target.value)}
              className={SSH_INPUT_CLASS}
            />
            {nameTaken ? (
              <small className="ss-field__error" role="alert">
                {t('sshServers.addDialog.nameTaken', { name: trimmedName || server.alias })}
              </small>
            ) : (
              <small className="ss-field__hint">
                {fromConfig
                  ? t('sshServers.editDialog.nameConfigHint')
                  : t('sshServers.addDialog.nameHint')}
              </small>
            )}
          </label>

          <SshMoreOptions
            open={moreOpen}
            onOpenChange={setMoreOpen}
            servers={servers}
            editingId={server.id}
            allGroups={allGroups}
            jumpServerId={jumpServerId}
            onJumpChange={setJumpServerId}
            group={group}
            onGroupChange={setGroup}
            production={production}
            onProductionChange={setProduction}
            disabled={saving}
          >
            <div className="ss-field">
              <span>{t('sshServers.editDialog.hostKey')}</span>
              {server.hostKey && (
                <div className="ss-fp ss-fp--form">
                  <span className="ss-fp__algo">{shortHostKeyAlgo(server.hostKey.algorithm)}</span>
                  <code data-selectable="" title={server.hostKey.fingerprint}>
                    {server.hostKey.fingerprint}
                  </code>
                  <CopyAction
                    text={server.hostKey.fingerprint}
                    label={t('sshServers.actions.copy')}
                  />
                </div>
              )}
              <small className="ss-field__hint">
                {formatHostKeyTrustHint(server, t)}
                {server.hostKey
                  ? ` · ${formatCheckedAgo(server.hostKey.verifiedAt, now, t) ?? ''}`
                  : ''}
              </small>
            </div>
          </SshMoreOptions>
        </div>

        {error && (
          <div className="k-alert ss-form-error" data-tone="red" role="alert">
            <Icon icon={Alert02Icon} size={16} />
            <span className="k-alert__body">
              <small>{error}</small>
            </span>
          </div>
        )}

        <DialogFooter className="ss-dialog-footer">
          <SshDeleteConfirm
            server={server}
            credentials={credentials}
            usage={usage}
            variant="button"
            disabled={saving}
            onConfirm={() => {
              onClose()
              onDelete(server)
            }}
          />
          <span className="ss-dialog-btns">
            <Button type="button" variant="outline" size="md" disabled={saving} onClick={onClose}>
              {t('sshServers.actions.cancel')}
            </Button>
            <Button type="submit" size="md" disabled={!canSave}>
              {saving && <Spinner data-icon="inline-start" />}
              {loginMode === 'changeShared'
                ? t('sshServers.editDialog.saveAndCheck')
                : t('sshServers.actions.save')}
            </Button>
          </span>
        </DialogFooter>
      </form>
    </DialogContent>
  )
}
