// Edit dialog for a single Managed SSH Server (opened from the row's pencil button).
// Supports switching sign-in mode (SSH config, saved credentials, or creating a new password/key),
// viewing read-only SSH config address with "Open config" or editing manual connection details,
// changing group/note/production tier, and viewing/copying the trusted host key.

import { useMemo, useState, type FormEvent } from 'react'
import {
  Add01Icon,
  Alert02Icon,
  ArrowDown01Icon,
  Key01Icon,
  ServerStack02Icon,
  SquareLockPasswordIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  formatSshDialogError,
  isConfigSshServer,
  serverSignInMode,
  validateManualSshServerInput,
  type ManagedSshServer,
  type SshCredentialMeta,
  type SshManualServerField,
  type SshServerUpsertInput,
  type SshSignInMode,
} from '@shared/ssh-vault'
import { Icon } from '@renderer/components/affect/app-shell'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { CopyAction, SetButton } from '../controls'
import type { SshQuickCredentialKind } from './ssh-credential-quick-dialog'
import {
  displayConfigPath,
  formatCheckedAgo,
  formatCredentialType,
  formatHostKeyTrustHint,
  formatManualSshValidationError,
  formatServerAddress,
  shortHostKeyAlgo,
} from './ssh-format'
import './ssh-servers.css'

export function SshEditDialog({
  open,
  server,
  servers,
  credentials,
  allGroups,
  onOpenChange,
  onSaved,
  onCreateCredential,
}: {
  open: boolean
  server: ManagedSshServer | null
  servers: ManagedSshServer[]
  credentials: SshCredentialMeta[]
  allGroups: string[]
  onOpenChange: (open: boolean) => void
  onSaved: (server: ManagedSshServer, shouldRecheck: boolean) => void
  onCreateCredential: (server: ManagedSshServer, kind: SshQuickCredentialKind) => void
}) {
  return (
    <Dialog open={open && server !== null} onOpenChange={onOpenChange}>
      {open && server && (
        <SshEditDialogBody
          key={server.id}
          server={server}
          servers={servers}
          credentials={credentials}
          allGroups={allGroups}
          onOpenChange={onOpenChange}
          onSaved={onSaved}
          onCreateCredential={onCreateCredential}
        />
      )}
    </Dialog>
  )
}

function SshEditDialogBody({
  server,
  servers,
  credentials,
  allGroups,
  onOpenChange,
  onSaved,
  onCreateCredential,
}: {
  server: ManagedSshServer
  servers: ManagedSshServer[]
  credentials: SshCredentialMeta[]
  allGroups: string[]
  onOpenChange: (open: boolean) => void
  onSaved: (server: ManagedSshServer, shouldRecheck: boolean) => void
  onCreateCredential: (server: ManagedSshServer, kind: SshQuickCredentialKind) => void
}) {
  const { t } = useTranslation('settings')
  const { api, hostId } = useHostScope()
  const fromConfig = isConfigSshServer(server)
  const canOpenConfig = fromConfig && !isWeb && hostId === null

  const initialMode = serverSignInMode(server)
  const [signIn, setSignIn] = useState<SshSignInMode>(initialMode)
  const [credentialId, setCredentialId] = useState<string>(server.credentialId ?? '')

  // Editable connection fields for manually entered servers
  const [alias, setAlias] = useState(server.alias)
  const [host, setHost] = useState(server.host)
  const [port, setPort] = useState(String(server.port))
  const [username, setUsername] = useState(server.username)
  const [jumpServerId, setJumpServerId] = useState(server.jumpServerId ?? '')

  // Shared metadata fields
  const initialGroup = server.groups[0] ?? ''
  const [group, setGroup] = useState(initialGroup)
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [note, setNote] = useState(server.note)
  const [isProduction, setIsProduction] = useState(server.tier === 'production')
  const [saving, setSaving] = useState(false)
  const [submitError, setSubmitError] = useState<{
    field?: SshManualServerField
    message: string
  } | null>(null)

  const [renderedAt] = useState(() => Date.now())

  const serverById = useMemo(() => new Map(servers.map((s) => [s.id, s])), [servers])
  const credById = useMemo(() => new Map(credentials.map((c) => [c.id, c])), [credentials])
  const jumpOptions = useMemo(() => servers.filter((s) => s.id !== server.id), [servers, server.id])

  const selectedCred = credentialId ? credById.get(credentialId) : undefined
  const signInLabel =
    signIn === 'ssh_config'
      ? t('sshServers.signIn.sshConfig')
      : selectedCred
        ? selectedCred.name
        : t('sshServers.signIn.chooseCredential')

  const signInHint =
    signIn === 'ssh_config'
      ? t('sshServers.edit.signInConfigHint')
      : selectedCred
        ? fromConfig
          ? t('sshServers.edit.signInOverrideHint')
          : t('sshServers.edit.signInCredentialHint')
        : t('sshServers.edit.signInUnboundHint')

  const jumpDisplay =
    (server.jumpServerId ? serverById.get(server.jumpServerId)?.alias : undefined) ??
    server.proxyJump

  const subtitleParts = [
    formatServerAddress(server),
    server.remoteOsLabel,
    (() => {
      const ago = formatCheckedAgo(server.lastCheck?.checkedAt, renderedAt, t)
      return ago ? t('sshServers.edit.checkedAgo', { ago }) : null
    })(),
  ].filter(Boolean)

  const handleOpenConfig = async (): Promise<void> => {
    setSubmitError(null)
    try {
      await api.sshVault.openConfig(server.id)
    } catch (error) {
      setSubmitError({ message: formatSshDialogError(error) })
    }
  }

  const handleSubmit = async (event?: FormEvent): Promise<void> => {
    event?.preventDefault()
    if (saving) return
    setSubmitError(null)

    let finalAlias = server.alias
    let nextHost = server.host
    let nextUser = server.username
    let nextPort = server.port
    let nextJumpServerId = server.jumpServerId ?? null

    if (!fromConfig) {
      const checked = validateManualSshServerInput(
        { alias, host, username, port, jumpServerId },
        servers,
        { editingServerId: server.id },
      )
      if (!checked.ok) {
        setSubmitError({
          field: checked.error.field,
          message: formatManualSshValidationError(checked.error, alias, t),
        })
        return
      }
      finalAlias = checked.alias
      nextHost = checked.host
      nextUser = checked.username
      nextPort = checked.port
      nextJumpServerId = checked.jumpServerId
    }

    const nextGroups = (() => {
      const trimmed = group.trim()
      if (!trimmed) return []
      // Preserve any extra groups after the primary one when editing
      const rest = server.groups.slice(1).filter((g) => g !== trimmed)
      return [trimmed, ...rest]
    })()

    const nextCredId = signIn === 'ssh_config' ? null : credentialId || null

    const connectionChanged =
      signIn !== initialMode ||
      nextCredId !== server.credentialId ||
      nextHost !== server.host ||
      nextPort !== server.port ||
      nextUser !== server.username ||
      (!fromConfig && nextJumpServerId !== (server.jumpServerId ?? null))

    setSaving(true)
    try {
      const input: SshServerUpsertInput = {
        id: server.id,
        alias: finalAlias,
        host: nextHost,
        port: nextPort,
        username: nextUser,
        groups: nextGroups,
        tier: isProduction ? 'production' : 'standard',
        jumpServerId: nextJumpServerId,
        proxyJump: server.proxyJump,
        configFile: server.configFile,
        source: server.source,
        signIn,
        credentialId: nextCredId,
        note: note.trim(),
      }
      const saved = await api.sshVault.upsertServer(input)
      onOpenChange(false)
      onSaved(saved, connectionChanged)
    } catch (error) {
      setSubmitError({ message: formatSshDialogError(error) })
    } finally {
      setSaving(false)
    }
  }

  const canSubmit =
    !saving &&
    (fromConfig ||
      (alias.trim().length > 0 && host.trim().length > 0 && username.trim().length > 0))

  const inputClass =
    'h-(--button-height) w-full min-w-0 rounded-lg border border-input bg-card px-2.75 py-1 text-control shadow-field outline-none focus:border-(--control-on) focus:shadow-[0_0_0_3px_var(--control-on-tint)] aria-invalid:border-(--tone-red) aria-invalid:focus:border-(--tone-red)'
  const selectClass =
    'ss-select h-(--button-height) w-full min-w-0 rounded-lg border border-input bg-card px-2.75 py-1 text-control shadow-field outline-none focus-visible:border-(--control-on) focus-visible:shadow-[0_0_0_3px_var(--control-on-tint)] aria-invalid:border-(--tone-red)'

  const configPathDisplay = displayConfigPath(server.configFile)
  const failedOnConfig =
    server.lastCheck?.status === 'signin_failed' && serverSignInMode(server) === 'ssh_config'

  return (
    <DialogContent className="sm:max-w-[500px]">
      <form noValidate onSubmit={(e) => void handleSubmit(e)} className="grid gap-4">
        <DialogHeader>
          <DialogTitle>{t('sshServers.edit.title', { alias: server.alias })}</DialogTitle>
          <DialogDescription>{subtitleParts.join(' · ')}</DialogDescription>
        </DialogHeader>

        <div className="ss-fields">
          {/* Sign in with */}
          <div className="ss-field">
            <span>{t('sshServers.edit.signInWith')}</span>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <button type="button" className={selectClass} disabled={saving}>
                    <span className="truncate">{signInLabel}</span>
                    <Icon icon={ArrowDown01Icon} size={14} />
                  </button>
                }
              />
              <DropdownMenuContent align="start" className="w-[280px]">
                {fromConfig && (
                  <DropdownMenuItem
                    onClick={() => {
                      setSignIn('ssh_config')
                      setCredentialId('')
                    }}
                  >
                    <Icon icon={ServerStack02Icon} size={15} />
                    <span className="ss-mi-text">
                      <b>{t('sshServers.signIn.sshConfig')}</b>
                      {failedOnConfig && <small>{t('sshServers.signIn.failedJustNow')}</small>}
                    </span>
                    {signIn === 'ssh_config' && <Icon icon={Tick02Icon} size={14} />}
                  </DropdownMenuItem>
                )}
                {credentials.map((cred) => {
                  const selected = signIn === 'credential' && credentialId === cred.id
                  return (
                    <DropdownMenuItem
                      key={cred.id}
                      onClick={() => {
                        setSignIn('credential')
                        setCredentialId(cred.id)
                      }}
                    >
                      <Icon
                        icon={
                          cred.authType === 'managed_password' ? SquareLockPasswordIcon : Key01Icon
                        }
                        size={15}
                      />
                      <span className="ss-mi-text">
                        <b>{cred.name}</b>
                        <small>{formatCredentialType(cred, t)}</small>
                      </span>
                      {selected && <Icon icon={Tick02Icon} size={14} />}
                    </DropdownMenuItem>
                  )
                })}
                {(fromConfig || credentials.length > 0) && <DropdownMenuSeparator />}
                <DropdownMenuItem
                  onClick={() => {
                    onOpenChange(false)
                    onCreateCredential(server, 'password')
                  }}
                >
                  <Icon icon={Add01Icon} size={15} />
                  <span className="ss-mi-text">
                    <b>{t('sshServers.signIn.newPassword')}</b>
                  </span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    onOpenChange(false)
                    onCreateCredential(server, 'key')
                  }}
                >
                  <Icon icon={Add01Icon} size={15} />
                  <span className="ss-mi-text">
                    <b>{t('sshServers.signIn.newKey')}</b>
                  </span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <small className="ss-field__hint">{signInHint}</small>
          </div>

          {/* Address: read-only from SSH config, or editable for manual servers */}
          {fromConfig ? (
            <div className="ss-field">
              <span>{t('sshServers.edit.address')}</span>
              <div className="ss-ro">
                <span className="ss-ro__l">
                  <span className="ss-addr">{formatServerAddress(server, true)}</span>
                  <span className="ss-ro__src">
                    {jumpDisplay ? `${t('sshServers.row.via', { jump: jumpDisplay })} · ` : ''}
                    <code className="ss-code">Host {server.alias}</code>{' '}
                    {t('sshServers.edit.inFile', { path: configPathDisplay })}
                  </span>
                </span>
                {canOpenConfig && (
                  <button type="button" className="ss-link" onClick={() => void handleOpenConfig()}>
                    {t('sshServers.edit.openConfig')}
                  </button>
                )}
              </div>
              <small className="ss-field__hint">{t('sshServers.edit.addressConfigHint')}</small>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              <label className="ss-field">
                <span>{t('sshServers.fields.alias')}</span>
                <input
                  type="text"
                  value={alias}
                  aria-invalid={submitError?.field === 'alias' || undefined}
                  onChange={(e) => {
                    setAlias(e.target.value)
                    if (submitError) setSubmitError(null)
                  }}
                  className={`${inputClass} font-mono`}
                  disabled={saving}
                />
              </label>
              <label className="ss-field">
                <span>{t('sshServers.fields.host')}</span>
                <input
                  type="text"
                  value={host}
                  aria-invalid={submitError?.field === 'host' || undefined}
                  onChange={(e) => {
                    setHost(e.target.value)
                    if (submitError) setSubmitError(null)
                  }}
                  className={`${inputClass} font-mono`}
                  disabled={saving}
                />
              </label>
              <label className="ss-field">
                <span>{t('sshServers.fields.username')}</span>
                <input
                  type="text"
                  value={username}
                  aria-invalid={submitError?.field === 'username' || undefined}
                  onChange={(e) => {
                    setUsername(e.target.value)
                    if (submitError) setSubmitError(null)
                  }}
                  className={`${inputClass} font-mono`}
                  disabled={saving}
                />
              </label>
              <label className="ss-field">
                <span>{t('sshServers.fields.port')}</span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={port}
                  aria-invalid={submitError?.field === 'port' || undefined}
                  onChange={(e) => {
                    setPort(e.target.value)
                    if (submitError) setSubmitError(null)
                  }}
                  placeholder="22"
                  className={`${inputClass} font-mono tabular-nums`}
                  disabled={saving}
                />
              </label>
              {jumpOptions.length > 0 && (
                <div className="ss-field col-span-2">
                  <span>{t('sshServers.fields.jumpHost')}</span>
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <button
                          type="button"
                          className={selectClass}
                          aria-invalid={submitError?.field === 'jump' || undefined}
                          disabled={saving}
                        >
                          <span className="truncate">
                            {jumpServerId
                              ? (serverById.get(jumpServerId)?.alias ?? jumpServerId)
                              : t('sshServers.fields.noJumpHost')}
                          </span>
                          <Icon icon={ArrowDown01Icon} size={14} />
                        </button>
                      }
                    />
                    <DropdownMenuContent align="start" className="w-[260px]">
                      <DropdownMenuItem
                        onClick={() => {
                          setJumpServerId('')
                          if (submitError) setSubmitError(null)
                        }}
                      >
                        <span className="ss-mi-text">
                          <b>{t('sshServers.fields.noJumpHost')}</b>
                        </span>
                        {!jumpServerId && <Icon icon={Tick02Icon} size={14} />}
                      </DropdownMenuItem>
                      {jumpOptions.map((opt) => (
                        <DropdownMenuItem
                          key={opt.id}
                          onClick={() => {
                            setJumpServerId(opt.id)
                            if (submitError) setSubmitError(null)
                          }}
                        >
                          <span className="ss-mi-text">
                            <b>{opt.alias}</b>
                            <small>{formatServerAddress(opt)}</small>
                          </span>
                          {jumpServerId === opt.id && <Icon icon={Tick02Icon} size={14} />}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              )}
            </div>
          )}

          {/* Group + Note */}
          <div className="ss-two">
            <div className="ss-field">
              <span>{t('sshServers.fields.group')}</span>
              {creatingGroup ? (
                <input
                  type="text"
                  autoFocus
                  value={group}
                  onChange={(e) => setGroup(e.target.value)}
                  onBlur={() => {
                    if (!group.trim()) setCreatingGroup(false)
                  }}
                  placeholder={t('sshServers.edit.groupPlaceholder')}
                  className={inputClass}
                  disabled={saving}
                />
              ) : (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <button type="button" className={selectClass} disabled={saving}>
                        <span className="truncate">{group || t('sshServers.groups.none')}</span>
                        <Icon icon={ArrowDown01Icon} size={14} />
                      </button>
                    }
                  />
                  <DropdownMenuContent align="start" className="w-[200px]">
                    <DropdownMenuItem onClick={() => setGroup('')}>
                      <span className="ss-mi-text">
                        <b>{t('sshServers.groups.none')}</b>
                      </span>
                      {!group && <Icon icon={Tick02Icon} size={14} />}
                    </DropdownMenuItem>
                    {allGroups.map((g) => (
                      <DropdownMenuItem key={g} onClick={() => setGroup(g)}>
                        <span className="ss-mi-text">
                          <b>{g}</b>
                        </span>
                        {group === g && <Icon icon={Tick02Icon} size={14} />}
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onClick={() => {
                        setGroup('')
                        setCreatingGroup(true)
                      }}
                    >
                      <Icon icon={Add01Icon} size={14} />
                      <span className="ss-mi-text">
                        <b>{t('sshServers.groups.newGroup')}</b>
                      </span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>

            <label className="ss-field">
              <span>{t('sshServers.edit.note')}</span>
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={t('sshServers.fields.notePlaceholder')}
                className={inputClass}
                disabled={saving}
              />
            </label>
          </div>

          {/* Production checkbox */}
          <label className="ss-checkline">
            <Checkbox
              checked={isProduction}
              onCheckedChange={(checked) => setIsProduction(Boolean(checked))}
              disabled={saving}
            />
            <span>
              <b>{t('sshServers.edit.production')}</b>
              <small>{t('sshServers.edit.productionHint')}</small>
            </span>
          </label>

          {/* Host key */}
          <div className="ss-field">
            <span>{t('sshServers.edit.hostKey')}</span>
            {server.hostKey ? (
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
            ) : null}
            <small className="ss-field__hint">{formatHostKeyTrustHint(server, t)}</small>
          </div>
        </div>

        {submitError && (
          <div className="k-alert ss-form-error" data-tone="red" role="alert">
            <Icon icon={Alert02Icon} size={16} />
            <span className="k-alert__body">
              <small>{submitError.message}</small>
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
              {t('sshServers.actions.save')}
            </SetButton>
          </div>
        </div>
      </form>
    </DialogContent>
  )
}
