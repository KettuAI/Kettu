// Shared SSH Credentials sub-page (Settings › Developer tools › SSH servers › Credentials).
// Supports managed private keys, passwords, local key files, and SSH agents (defaulting to the
// system agent via SSH_AUTH_SOCK, with 1Password and custom sockets as optional choices).

import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react'
import {
  Add01Icon,
  Alert02Icon,
  ArrowLeft01Icon,
  Delete02Icon,
  Edit02Icon,
  FolderOpenIcon,
  Key01Icon,
  LockPasswordIcon,
  Shield01Icon,
  Tick02Icon,
  Upload01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  formatSshDialogError,
  normalizeSshKeyFilePath,
  type SshAgentProvider,
  type SshAuthType,
  type SshCredentialMeta,
  type SshCredentialUpsertInput,
  type SshKeyFileInspection,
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
import { toast } from '@renderer/components/ui/toast'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostSshState } from '@renderer/stores/ssh-vault'
import { settingsBack } from '@renderer/stores/view'
import { SetButton } from '../controls'
import { formatKeyFileInspectionMessage } from './ssh-format'
import './ssh-servers.css'

const AUTH_TYPES: readonly SshAuthType[] = [
  'managed_key',
  'managed_password',
  'key_file',
  'ssh_agent',
]

const AGENT_PROVIDERS: readonly SshAgentProvider[] = ['system', '1password', 'custom']

export function SshCredentialsPage() {
  const { t } = useTranslation('settings')
  const { t: tSsh } = useTranslation('ssh')
  const scope = useHostScope()
  const { snapshot } = useHostSshState(scope.hostId)
  const credentials = snapshot?.credentials ?? []
  const servers = snapshot?.servers ?? []
  const plainTextSecrets = snapshot?.plainTextSecrets ?? false

  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<SshCredentialMeta | null>(null)
  const [name, setName] = useState('')
  const [authType, setAuthType] = useState<SshAuthType>('managed_key')
  const [privateKey, setPrivateKey] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [clearPassphrase, setClearPassphrase] = useState(false)
  const [password, setPassword] = useState('')
  const [keyFilePath, setKeyFilePath] = useState('')
  const [agentProvider, setAgentProvider] = useState<SshAgentProvider>('system')
  const [agentSocketPath, setAgentSocketPath] = useState('')
  const [agentPublicKey, setAgentPublicKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [dialogError, setDialogError] = useState<string | null>(null)
  const [browsingKeyFile, setBrowsingKeyFile] = useState(false)
  const [keyFileInspecting, setKeyFileInspecting] = useState(false)
  const [keyFileInspection, setKeyFileInspection] = useState<{
    path: string
    result: SshKeyFileInspection
  } | null>(null)
  const inspectSeqRef = useRef(0)

  const canBrowseLocalKeyFile = !isWeb && scope.hostId === null
  const normalizedKeyFilePath = normalizeSshKeyFilePath(keyFilePath)

  const runKeyFileInspection = useCallback(
    async (rawPath: string): Promise<SshKeyFileInspection | null> => {
      const normalized = normalizeSshKeyFilePath(rawPath)
      const seq = ++inspectSeqRef.current
      if (!normalized) {
        setKeyFileInspecting(false)
        setKeyFileInspection(null)
        return null
      }
      setKeyFileInspecting(true)
      try {
        const result = await scope.api.sshVault.inspectKeyFile(normalized)
        if (seq === inspectSeqRef.current) {
          setKeyFileInspection({ path: normalized, result })
        }
        return result
      } catch (error) {
        if (seq === inspectSeqRef.current) {
          setKeyFileInspection(null)
          setDialogError(formatSshDialogError(error))
        }
        return null
      } finally {
        if (seq === inspectSeqRef.current) {
          setKeyFileInspecting(false)
        }
      }
    },
    [scope.api.sshVault],
  )

  useEffect(() => {
    if (!dialogOpen || authType !== 'key_file' || !normalizedKeyFilePath) return
    if (keyFileInspection?.path === normalizedKeyFilePath) return
    const timer = window.setTimeout(() => {
      void runKeyFileInspection(normalizedKeyFilePath)
    }, 300)
    return () => window.clearTimeout(timer)
  }, [authType, dialogOpen, keyFileInspection?.path, normalizedKeyFilePath, runKeyFileInspection])

  const openNew = (): void => {
    inspectSeqRef.current += 1
    setEditing(null)
    setName('')
    setAuthType('managed_key')
    setPrivateKey('')
    setPassphrase('')
    setClearPassphrase(false)
    setPassword('')
    setKeyFilePath('')
    setAgentProvider('system')
    setAgentSocketPath('')
    setAgentPublicKey('')
    setKeyFileInspecting(false)
    setKeyFileInspection(null)
    setDialogError(null)
    setDialogOpen(true)
  }

  const openEdit = (cred: SshCredentialMeta): void => {
    inspectSeqRef.current += 1
    setEditing(cred)
    setName(cred.name)
    setAuthType(cred.authType)
    setPrivateKey('')
    setPassphrase('')
    setClearPassphrase(false)
    setPassword('')
    setKeyFilePath(cred.keyFilePath ?? '')
    setAgentProvider(cred.agentProvider ?? 'system')
    setAgentSocketPath(cred.agentSocketPath ?? '')
    setAgentPublicKey(cred.agentPublicKey ?? '')
    setKeyFileInspecting(false)
    setKeyFileInspection(null)
    setDialogError(null)
    setDialogOpen(true)
    if (cred.authType === 'key_file' && cred.keyFilePath) {
      void runKeyFileInspection(cred.keyFilePath)
    }
  }

  const handleBrowseKeyFile = async (): Promise<void> => {
    if (!canBrowseLocalKeyFile || browsingKeyFile) return
    setBrowsingKeyFile(true)
    setDialogError(null)
    try {
      const picked = await scope.api.sshVault.chooseKeyFile(normalizedKeyFilePath || undefined)
      if (!picked) return
      setKeyFilePath(picked)
      const result = await runKeyFileInspection(picked)
      if (!editing && !name.trim() && result?.status === 'valid') {
        const base = picked.split(/[/\\]/).pop() ?? ''
        const stem = base.replace(/\.(?:pem|key|openssh)$/i, '') || base
        if (stem) setName(stem)
      }
    } catch (error) {
      setDialogError(formatSshDialogError(error))
    } finally {
      setBrowsingKeyFile(false)
    }
  }

  const handleFileImport = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0]
    if (!file) return
    if (file.size > 64 * 1024) {
      setDialogError(t('sshServers.credentials.keyTooLarge'))
      event.target.value = ''
      return
    }
    setDialogError(null)
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setPrivateKey(reader.result)
        if (!name.trim()) setName(file.name.replace(/\.[^.]+$/, ''))
      }
    }
    reader.readAsText(file)
    event.target.value = ''
  }

  const currentKeyFileInspection =
    authType === 'key_file' && keyFileInspection?.path === normalizedKeyFilePath
      ? keyFileInspection.result
      : null
  const keyFileInvalid =
    currentKeyFileInspection !== null && currentKeyFileInspection.status !== 'valid'

  const handleSave = async (): Promise<void> => {
    setDialogError(null)
    if (authType === 'key_file') {
      const checked =
        currentKeyFileInspection ?? (await runKeyFileInspection(normalizedKeyFilePath))
      if (!checked || checked.status !== 'valid') {
        return
      }
    }
    setSaving(true)
    try {
      const input: SshCredentialUpsertInput = {
        ...(editing ? { id: editing.id } : {}),
        name: name.trim(),
        authType,
        ...(authType === 'managed_key'
          ? {
              ...(privateKey.trim() ? { privateKey: privateKey.trim() } : {}),
              ...(passphrase ? { passphrase } : {}),
            }
          : authType === 'managed_password'
            ? { ...(password ? { password } : {}) }
            : authType === 'key_file'
              ? {
                  keyFilePath: normalizedKeyFilePath,
                  ...(passphrase
                    ? { passphrase }
                    : clearPassphrase && editing?.authType === 'key_file' && editing.hasPassphrase
                      ? { clearPassphrase: true }
                      : {}),
                }
              : {
                  agentProvider,
                  agentSocketPath: agentProvider === 'system' ? '' : agentSocketPath.trim(),
                  agentPublicKey: agentPublicKey.trim(),
                }),
      }
      await scope.api.sshVault.upsertCredential(input)
      toast(
        editing
          ? t('sshServers.credentials.toastUpdated')
          : t('sshServers.credentials.toastCreated'),
      )
      setDialogOpen(false)
    } catch (error) {
      setDialogError(formatSshDialogError(error))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (cred: SshCredentialMeta): Promise<void> => {
    try {
      await scope.api.sshVault.deleteCredential(cred.id)
      toast(t('sshServers.credentials.toastDeleted', { name: cred.name }))
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error))
    }
  }

  const canSave =
    !saving &&
    name.trim().length > 0 &&
    (authType === 'managed_key'
      ? Boolean(editing?.authType === authType || privateKey.trim())
      : authType === 'managed_password'
        ? Boolean(editing?.authType === authType || password)
        : authType === 'key_file'
          ? normalizedKeyFilePath.length > 0 && !keyFileInspecting && !keyFileInvalid
          : agentProvider !== 'custom' || agentSocketPath.trim().length > 0)

  return (
    <div className="flex flex-col gap-5">
      <div>
        <button type="button" onClick={() => settingsBack()} className="k-back">
          <Icon icon={ArrowLeft01Icon} size={14} />
          {t('sections.devtools')}
        </button>
        <div className="flex items-start justify-between gap-3">
          <div>
            <h1 className="ui-as-page-title">{t('sshServers.credentials.title')}</h1>
            <p className="ui-as-page-sub k-page-sub">{t('sshServers.credentials.subtitle')}</p>
          </div>
          <SetButton
            type="button"
            variant="primary"
            size="md"
            icon={<Icon icon={Add01Icon} size={14} />}
            onClick={openNew}
          >
            {t('sshServers.credentials.add')}
          </SetButton>
        </div>
      </div>

      {plainTextSecrets && (
        <div className="flex items-start gap-2 rounded-xl border border-border-subtle bg-(--warning-tint) px-3.5 py-2.5 text-hint text-(--warning)">
          <HugeiconsIcon
            icon={Alert02Icon}
            size={15}
            strokeWidth={1.9}
            className="mt-0.5 shrink-0"
          />
          <span>{t('sshServers.credentials.plainTextNote')}</span>
        </div>
      )}

      {credentials.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-2xl border border-border-default bg-surface px-6 py-10 text-center">
          <div className="flex size-10 items-center justify-center rounded-xl bg-subtle text-secondary">
            <HugeiconsIcon icon={Key01Icon} size={20} strokeWidth={1.7} />
          </div>
          <div>
            <p className="text-ui font-medium text-foreground">
              {t('sshServers.credentials.emptyTitle')}
            </p>
            <p className="mt-1 max-w-md text-hint text-secondary">
              {t('sshServers.credentials.emptyHint')}
            </p>
          </div>
          <Button type="button" size="dialog" onClick={openNew}>
            <HugeiconsIcon icon={Add01Icon} size={14} strokeWidth={2} />
            <span>{t('sshServers.credentials.add')}</span>
          </Button>
        </div>
      ) : (
        <div className="divide-y divide-border-subtle overflow-hidden rounded-2xl border border-border-default bg-surface">
          {credentials.map((cred) => {
            const boundCount = servers.filter((s) => s.credentialId === cred.id).length
            const isIsolated = cred.authType !== 'key_file'
            const effectiveAgentProvider: SshAgentProvider = cred.agentProvider ?? 'system'
            const storageLabel =
              cred.authType === 'ssh_agent'
                ? effectiveAgentProvider === '1password'
                  ? t('sshServers.credentials.badgeAgent1Password')
                  : effectiveAgentProvider === 'system'
                    ? t('sshServers.credentials.badgeAgentSystem')
                    : t('sshServers.credentials.badgeAgentCustom')
                : !isIsolated
                  ? t('sshServers.credentials.badgeLocalFile')
                  : plainTextSecrets
                    ? t('sshServers.credentials.badgeFile0600')
                    : t('sshServers.credentials.badgeKeychain')
            const agentEndpointText =
              effectiveAgentProvider === 'system'
                ? 'SSH_AUTH_SOCK'
                : effectiveAgentProvider === 'custom'
                  ? (cred.agentSocketPath ?? '')
                  : (cred.agentSocketPath ?? t('sshServers.credentials.agentDefaultEndpoint'))
            const agentPinText = cred.keyFingerprint
              ? `${cred.keyAlgorithm ? `${cred.keyAlgorithm} ` : ''}${cred.keyFingerprint}`
              : ''
            const detailText =
              cred.authType === 'managed_key'
                ? `${cred.keyAlgorithm ?? 'key'} · ${cred.keyFingerprint ?? ''}`
                : cred.authType === 'managed_password'
                  ? t('sshServers.credentials.passwordMasked')
                  : cred.authType === 'key_file'
                    ? (cred.keyFilePath ?? '')
                    : [agentEndpointText, agentPinText].filter(Boolean).join(' · ')
            return (
              <div key={cred.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
                <div className="flex min-w-0 flex-[1_1_15rem] items-start gap-3">
                  <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-subtle text-secondary">
                    <HugeiconsIcon
                      icon={cred.authType === 'managed_password' ? LockPasswordIcon : Key01Icon}
                      size={16}
                      strokeWidth={1.8}
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        title={cred.name}
                        className="min-w-0 max-w-full truncate text-ui font-medium text-foreground"
                      >
                        {cred.name}
                      </span>
                      <span
                        className={cn(
                          'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                          isIsolated
                            ? 'bg-(--success-tint) text-(--success)'
                            : 'bg-(--warning-tint) text-(--warning)',
                        )}
                      >
                        <HugeiconsIcon
                          icon={isIsolated ? Shield01Icon : Alert02Icon}
                          size={12}
                          strokeWidth={1.9}
                          className="shrink-0"
                        />
                        {storageLabel}
                      </span>
                      <span className="shrink-0 text-[12px] text-tertiary">
                        {t('sshServers.credentials.usedBy', { count: boundCount })}
                      </span>
                    </div>
                    {detailText && (
                      <p
                        title={detailText}
                        className="mt-0.5 truncate font-mono text-[11px] text-secondary"
                      >
                        {detailText}
                      </p>
                    )}
                  </div>
                </div>

                <div className="ml-auto flex shrink-0 items-center gap-1.5">
                  <Button type="button" variant="outline" size="xs" onClick={() => openEdit(cred)}>
                    <HugeiconsIcon icon={Edit02Icon} size={13} strokeWidth={1.8} />
                    <span>
                      {cred.authType === 'ssh_agent'
                        ? t('sshServers.actions.edit')
                        : t('sshServers.credentials.rotate')}
                    </span>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => void handleDelete(cred)}
                    aria-label={t('sshServers.actions.delete')}
                  >
                    <HugeiconsIcon icon={Delete02Icon} size={14} strokeWidth={1.8} />
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      <Dialog protected surface="secret-entry" open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {editing
                ? t('sshServers.credentials.editTitle')
                : t('sshServers.credentials.addTitle')}
            </DialogTitle>
            <DialogDescription>{t('sshServers.credentials.dialogDesc')}</DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1 text-hint">
              <span className="font-medium text-secondary">
                {t('sshServers.credentials.nameLabel')}
              </span>
              <input
                type="text"
                value={name}
                onChange={(e) => {
                  setName(e.target.value)
                  if (dialogError) setDialogError(null)
                }}
                placeholder={
                  authType === 'ssh_agent'
                    ? agentProvider === '1password'
                      ? '1Password SSH'
                      : 'local-ssh-agent'
                    : 'prod-deploy-ed25519'
                }
                className="h-8.5 rounded-lg border border-border-default bg-surface px-2.5 text-ui text-foreground outline-none focus:border-(--focus)"
              />
            </label>

            <div className="inline-grid grid-cols-2 rounded-xl bg-subtle p-1 text-hint font-medium sm:grid-cols-4">
              {AUTH_TYPES.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  aria-pressed={authType === kind}
                  onClick={() => {
                    if (kind !== 'key_file') {
                      inspectSeqRef.current += 1
                      setKeyFileInspecting(false)
                      setClearPassphrase(false)
                    }
                    setAuthType(kind)
                    if (dialogError) setDialogError(null)
                  }}
                  className={cn(
                    'whitespace-nowrap rounded-lg px-2 py-1.5 transition-colors',
                    authType === kind
                      ? 'bg-surface text-foreground shadow-sm'
                      : 'text-secondary hover:text-foreground',
                  )}
                >
                  {t(`sshServers.credentials.types.${kind}`)}
                </button>
              ))}
            </div>

            {authType === 'managed_key' && (
              <>
                <div className="flex flex-col gap-1 text-hint">
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-secondary">
                      {t('sshServers.credentials.pemLabel')}
                    </span>
                    <label className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[12px] font-medium text-foreground hover:bg-hover">
                      <HugeiconsIcon icon={Upload01Icon} size={13} strokeWidth={1.8} />
                      <span>{t('sshServers.credentials.importFile')}</span>
                      <input type="file" className="sr-only" onChange={handleFileImport} />
                    </label>
                  </div>
                  <textarea
                    rows={5}
                    value={privateKey}
                    onChange={(e) => {
                      setPrivateKey(e.target.value)
                      if (dialogError) setDialogError(null)
                    }}
                    placeholder={
                      editing?.authType === authType
                        ? t('sshServers.credentials.keepExistingPlaceholder')
                        : '-----BEGIN OPENSSH PRIVATE KEY-----\n...'
                    }
                    className="rounded-xl border border-border-default bg-(--bg-code-block) p-2.5 font-mono text-[11px] text-foreground outline-none focus:border-(--focus)"
                  />
                </div>
                <label className="flex flex-col gap-1 text-hint">
                  <span className="font-medium text-secondary">
                    {t('sshServers.credentials.passphraseLabel')}
                  </span>
                  <input
                    type="password"
                    value={passphrase}
                    onChange={(e) => setPassphrase(e.target.value)}
                    placeholder={t('sshServers.credentials.optional')}
                    className="h-8.5 rounded-lg border border-border-default bg-surface px-2.5 text-ui text-foreground outline-none focus:border-(--focus)"
                  />
                </label>
              </>
            )}

            {authType === 'managed_password' && (
              <label className="flex flex-col gap-1 text-hint">
                <span className="font-medium text-secondary">
                  {t('sshServers.credentials.passwordLabel')}
                </span>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value)
                    if (dialogError) setDialogError(null)
                  }}
                  placeholder={
                    editing?.authType === authType
                      ? t('sshServers.credentials.keepExistingPlaceholder')
                      : ''
                  }
                  className="h-8.5 rounded-lg border border-border-default bg-surface px-2.5 text-ui text-foreground outline-none focus:border-(--focus)"
                />
              </label>
            )}

            {authType === 'key_file' && (
              <>
                <div className="flex items-start gap-2 rounded-xl border border-border-subtle bg-(--warning-tint) p-2.5 text-[12px] text-(--warning)">
                  <HugeiconsIcon
                    icon={Alert02Icon}
                    size={15}
                    strokeWidth={1.9}
                    className="mt-0.5 shrink-0"
                  />
                  <span>{t('sshServers.credentials.localFileWarning')}</span>
                </div>
                <div className="flex flex-col gap-1 text-hint">
                  <label htmlFor="ssh-key-file-path" className="font-medium text-secondary">
                    {t('sshServers.credentials.keyFilePathLabel')}
                  </label>
                  <div className="ss-path-row">
                    <input
                      id="ssh-key-file-path"
                      type="text"
                      value={keyFilePath}
                      aria-invalid={keyFileInvalid || undefined}
                      spellCheck={false}
                      autoComplete="off"
                      onChange={(e) => {
                        const next = e.target.value
                        setKeyFilePath(next)
                        if (!normalizeSshKeyFilePath(next)) {
                          inspectSeqRef.current += 1
                          setKeyFileInspecting(false)
                          setKeyFileInspection(null)
                        }
                        if (dialogError) setDialogError(null)
                      }}
                      onBlur={() => {
                        if (
                          normalizedKeyFilePath &&
                          keyFileInspection?.path !== normalizedKeyFilePath
                        ) {
                          void runKeyFileInspection(normalizedKeyFilePath)
                        }
                      }}
                      placeholder="~/.ssh/id_ed25519"
                      className="h-8.5 min-w-0 flex-1 rounded-lg border border-border-default bg-surface px-2.5 font-mono text-ui text-foreground outline-none focus:border-(--focus) aria-invalid:border-(--tone-red) aria-invalid:focus:border-(--tone-red)"
                    />
                    {canBrowseLocalKeyFile && (
                      <Button
                        type="button"
                        variant="outline"
                        size="dialog"
                        disabled={browsingKeyFile || saving}
                        onClick={() => void handleBrowseKeyFile()}
                        className="h-8.5 shrink-0"
                      >
                        <HugeiconsIcon icon={FolderOpenIcon} size={14} strokeWidth={1.8} />
                        <span>{tSsh('keyFile.browse')}</span>
                      </Button>
                    )}
                  </div>
                  {keyFileInspecting && (
                    <p className="ss-key-hint" role="status">
                      <TurnDots phase="working" className="mt-0.5 size-2.5 shrink-0" />
                      <span>{tSsh('keyFile.check.checking')}</span>
                    </p>
                  )}
                  {!keyFileInspecting && currentKeyFileInspection?.status === 'valid' && (
                    <p
                      className="ss-key-hint"
                      data-state={currentKeyFileInspection.encrypted ? 'encrypted' : 'valid'}
                    >
                      <Icon
                        icon={currentKeyFileInspection.encrypted ? LockPasswordIcon : Tick02Icon}
                        size={13}
                      />
                      <span>{formatKeyFileInspectionMessage(currentKeyFileInspection, tSsh)}</span>
                    </p>
                  )}
                </div>
                {!keyFileInspecting && keyFileInvalid && currentKeyFileInspection && (
                  <div className="k-alert ss-form-error" data-tone="red" role="alert">
                    <Icon icon={Alert02Icon} size={16} />
                    <span className="k-alert__body">
                      <small>
                        {formatKeyFileInspectionMessage(currentKeyFileInspection, tSsh)}
                      </small>
                    </span>
                  </div>
                )}
                <div className="flex flex-col gap-1 text-hint">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="ssh-key-file-passphrase" className="font-medium text-secondary">
                      {t('sshServers.credentials.passphraseLabel')}
                    </label>
                    {editing?.authType === 'key_file' && editing.hasPassphrase && !passphrase && (
                      <button
                        type="button"
                        onClick={() => {
                          setClearPassphrase((prev) => !prev)
                          if (dialogError) setDialogError(null)
                        }}
                        className="cursor-pointer rounded-md px-2 py-0.5 text-[12px] font-medium text-secondary transition-colors hover:bg-hover hover:text-foreground"
                      >
                        {clearPassphrase
                          ? t('sshServers.credentials.keepPassphraseAction')
                          : t('sshServers.credentials.clearPassphraseAction')}
                      </button>
                    )}
                  </div>
                  <input
                    id="ssh-key-file-passphrase"
                    type="password"
                    value={passphrase}
                    onChange={(e) => {
                      const next = e.target.value
                      setPassphrase(next)
                      if (next && clearPassphrase) setClearPassphrase(false)
                      if (dialogError) setDialogError(null)
                    }}
                    placeholder={
                      editing?.authType === 'key_file' && editing.hasPassphrase
                        ? clearPassphrase
                          ? t('sshServers.credentials.passphraseWillClearPlaceholder')
                          : t('sshServers.credentials.keepExistingPlaceholder')
                        : currentKeyFileInspection?.status === 'valid' &&
                            currentKeyFileInspection.encrypted
                          ? tSsh('keyFile.passphraseRequiredPlaceholder')
                          : t('sshServers.credentials.optional')
                    }
                    className="h-8.5 rounded-lg border border-border-default bg-surface px-2.5 text-ui text-foreground outline-none focus:border-(--focus)"
                  />
                </div>
              </>
            )}

            {authType === 'ssh_agent' && (
              <>
                <div className="flex flex-col gap-1 text-hint">
                  <span className="font-medium text-secondary">
                    {t('sshServers.credentials.agentProviderLabel')}
                  </span>
                  <div className="inline-grid grid-cols-3 rounded-xl bg-subtle p-1 text-hint font-medium">
                    {AGENT_PROVIDERS.map((provider) => (
                      <button
                        key={provider}
                        type="button"
                        aria-pressed={agentProvider === provider}
                        onClick={() => setAgentProvider(provider)}
                        className={cn(
                          'whitespace-nowrap rounded-lg px-2 py-1.5 transition-colors',
                          agentProvider === provider
                            ? 'bg-surface text-foreground shadow-sm'
                            : 'text-secondary hover:text-foreground',
                        )}
                      >
                        {t(`sshServers.credentials.agentProviders.${provider}`)}
                      </button>
                    ))}
                  </div>
                </div>

                {agentProvider !== 'custom' && (
                  <div className="rounded-xl border border-border-subtle bg-subtle p-2.5 text-[12px] text-secondary">
                    {agentProvider === '1password'
                      ? t('sshServers.credentials.agentHint1Password')
                      : t('sshServers.credentials.agentHintSystem')}
                  </div>
                )}

                {(agentProvider === 'custom' ||
                  (agentProvider === '1password' && agentSocketPath.trim().length > 0)) && (
                  <label className="flex flex-col gap-1 text-hint">
                    <span className="font-medium text-secondary">
                      {t('sshServers.credentials.agentSocketPathLabel')}
                    </span>
                    <input
                      type="text"
                      value={agentSocketPath}
                      onChange={(e) => setAgentSocketPath(e.target.value)}
                      placeholder={t('sshServers.credentials.agentSocketPathPlaceholder')}
                      className="h-8.5 rounded-lg border border-border-default bg-surface px-2.5 font-mono text-ui text-foreground outline-none focus:border-(--focus)"
                    />
                    <span className="text-[12px] text-secondary">
                      {t('sshServers.credentials.agentHintCustom')}
                    </span>
                  </label>
                )}

                <label className="flex flex-col gap-1 text-hint">
                  <span className="font-medium text-secondary">
                    {t('sshServers.credentials.agentPublicKeyLabel')}
                  </span>
                  <input
                    type="text"
                    value={agentPublicKey}
                    onChange={(e) => setAgentPublicKey(e.target.value)}
                    placeholder={t('sshServers.credentials.agentPublicKeyPlaceholder')}
                    className="h-8.5 rounded-lg border border-border-default bg-surface px-2.5 font-mono text-ui text-foreground outline-none focus:border-(--focus)"
                  />
                  <span className="text-[12px] text-secondary">
                    {t('sshServers.credentials.agentPublicKeyHint')}
                  </span>
                </label>
              </>
            )}
          </div>

          {dialogError && (
            <div className="k-alert ss-form-error" data-tone="red" role="alert">
              <Icon icon={Alert02Icon} size={16} />
              <span className="k-alert__body">
                <small>{dialogError}</small>
              </span>
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="dialog"
              onClick={() => setDialogOpen(false)}
            >
              {t('sshServers.actions.cancel')}
            </Button>
            <Button
              type="button"
              size="dialog"
              disabled={!canSave}
              onClick={() => void handleSave()}
            >
              {saving ? (
                <TurnDots phase="working" className="size-3" />
              ) : (
                <HugeiconsIcon icon={Tick02Icon} size={14} strokeWidth={2} />
              )}
              <span>{t('sshServers.actions.save')}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
