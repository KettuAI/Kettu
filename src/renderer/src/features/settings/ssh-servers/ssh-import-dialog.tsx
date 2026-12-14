// Add Managed SSH Servers dialog with three tabs:
//   1. SSH config (discover hosts from ~/.ssh/config; Git-only hosts unchecked by default)
//   2. Enter manually (host, user, port, optional saved credential, jump host, group, note)
//   3. Paste a list (CSV batch with live parse preview)
// Every added server is automatically checked on the Servers page after closing.

import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import {
  Add01Icon,
  Alert02Icon,
  ArrowDown01Icon,
  CheckmarkCircle02Icon,
  Key01Icon,
  SquareLockPasswordIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import {
  formatSshDialogError,
  MAX_SSH_ALIAS_CHARS,
  parseSshCsvBatch,
  validateManualSshServerInput,
  type ManagedSshServer,
  type SshCredentialMeta,
  type SshImportCandidate,
  type SshManualServerField,
  type SshServerUpsertInput,
} from '@shared/ssh-vault'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl, type Segment } from '@renderer/components/segmented-control'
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
import { TurnDots } from '@renderer/features/session/turn-dots'
import { useHostScope } from '@renderer/stores/host-scope'
import { SetButton } from '../controls'
import {
  displayConfigPath,
  formatCredentialType,
  formatManualSshValidationError,
  formatServerAddress,
} from './ssh-format'
import './ssh-servers.css'

type AddTab = 'ssh-config' | 'manual' | 'csv'

const CSV_PLACEHOLDER = `prod-web-01, deploy@10.0.1.11:22, Cloud, production
prod-web-02, deploy@10.0.1.12:22, Cloud, production
staging-api, ubuntu@10.0.2.21, Cloud, standard`

export function SshImportDialog({
  open,
  servers,
  credentials,
  allGroups,
  onOpenChange,
  onImported,
}: {
  open: boolean
  servers: ManagedSshServer[]
  credentials: SshCredentialMeta[]
  allGroups: string[]
  onOpenChange: (open: boolean) => void
  onImported: (serverIds: string[]) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <SshImportDialogBody
          servers={servers}
          credentials={credentials}
          allGroups={allGroups}
          onOpenChange={onOpenChange}
          onImported={onImported}
        />
      )}
    </Dialog>
  )
}

function SshImportDialogBody({
  servers,
  credentials,
  allGroups,
  onOpenChange,
  onImported,
}: {
  servers: ManagedSshServer[]
  credentials: SshCredentialMeta[]
  allGroups: string[]
  onOpenChange: (open: boolean) => void
  onImported: (serverIds: string[]) => void
}) {
  const { t } = useTranslation('settings')
  const { api } = useHostScope()

  const [tab, setTab] = useState<AddTab>('ssh-config')
  const [saving, setSaving] = useState(false)
  const [submitError, setSubmitError] = useState<{
    field?: SshManualServerField
    message: string
  } | null>(null)

  // --- SSH config discovery ---
  const [discoverState, setDiscoverState] = useState<{
    done: boolean
    error: string | null
    candidates: SshImportCandidate[]
  }>({ done: false, error: null, candidates: [] })
  const [selectedAliases, setSelectedAliases] = useState<Set<string>>(() => new Set())
  const [batchGroup, setBatchGroup] = useState('')
  const [creatingBatchGroup, setCreatingBatchGroup] = useState(false)
  const [batchProduction, setBatchProduction] = useState(false)

  // --- Manual entry ---
  const [alias, setAlias] = useState('')
  const [host, setHost] = useState('')
  const [port, setPort] = useState('22')
  const [username, setUsername] = useState('root')
  const [manualGroup, setManualGroup] = useState('')
  const [manualProduction, setManualProduction] = useState(false)
  const [jumpServerId, setJumpServerId] = useState('')
  const [credentialId, setCredentialId] = useState(credentials[0]?.id ?? '')
  const [note, setNote] = useState('')

  // --- Paste a list (CSV) ---
  const [csvText, setCsvText] = useState('')
  const [csvCredentialId, setCsvCredentialId] = useState(credentials[0]?.id ?? '')
  const existingAliases = useMemo(
    () => new Set(servers.map((s) => s.alias.toLowerCase())),
    [servers],
  )
  const csvParsed = useMemo(
    () => parseSshCsvBatch(csvText, existingAliases),
    [csvText, existingAliases],
  )

  useEffect(() => {
    let cancelled = false
    void api.sshVault
      .discoverConfig()
      .then((res) => {
        if (cancelled) return
        if (res.state === 'ok') {
          setDiscoverState({ done: true, error: null, candidates: res.candidates })
          // Preselect hosts that are not already added and not Git-only.
          setSelectedAliases(
            new Set(
              res.candidates.filter((c) => !c.alreadyAdded && !c.gitOnly).map((c) => c.alias),
            ),
          )
        } else {
          setDiscoverState({ done: true, error: res.reason, candidates: [] })
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setDiscoverState({
          done: true,
          error: error instanceof Error ? error.message : String(error),
          candidates: [],
        })
      })
    return () => {
      cancelled = true
    }
  }, [api])

  const segments = useMemo<Segment<AddTab>[]>(
    () => [
      { value: 'ssh-config', label: t('sshServers.add.tabs.sshConfig') },
      { value: 'manual', label: t('sshServers.add.tabs.manual') },
      { value: 'csv', label: t('sshServers.add.tabs.csv') },
    ],
    [t],
  )

  const credById = useMemo(() => new Map(credentials.map((c) => [c.id, c])), [credentials])
  const serverById = useMemo(() => new Map(servers.map((s) => [s.id, s])), [servers])

  const selectableCandidates = useMemo(
    () => discoverState.candidates.filter((c) => !c.alreadyAdded),
    [discoverState.candidates],
  )
  const defaultSelectableCandidates = useMemo(
    () => selectableCandidates.filter((c) => !c.gitOnly),
    [selectableCandidates],
  )
  const selectedConfigCandidates = useMemo(
    () => selectableCandidates.filter((c) => selectedAliases.has(c.alias)),
    [selectableCandidates, selectedAliases],
  )
  const configSelectedCount = selectedConfigCandidates.length
  const configTotalCount = discoverState.candidates.length

  const headerChecked =
    selectableCandidates.length > 0 && configSelectedCount === selectableCandidates.length
  const headerIndeterminate =
    configSelectedCount > 0 && configSelectedCount < selectableCandidates.length

  const toggleAllConfig = (): void => {
    if (configSelectedCount > 0) {
      setSelectedAliases(new Set())
      return
    }
    const target =
      defaultSelectableCandidates.length > 0 ? defaultSelectableCandidates : selectableCandidates
    setSelectedAliases(new Set(target.map((c) => c.alias)))
  }

  const toggleAlias = (name: string): void => {
    setSelectedAliases((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  const configSourceDisplay = useMemo(() => {
    const firstFile = discoverState.candidates.find((c) => c.configFile)?.configFile
    return displayConfigPath(firstFile)
  }, [discoverState.candidates])

  const handleSubmit = async (): Promise<void> => {
    if (saving) return
    setSubmitError(null)

    let validatedManual: {
      alias: string
      host: string
      username: string
      port: number
      jumpServerId: string | null
    } | null = null

    if (tab === 'manual') {
      const checked = validateManualSshServerInput(
        { alias, host, username, port, jumpServerId },
        servers,
      )
      if (!checked.ok) {
        setSubmitError({
          field: checked.error.field,
          message: formatManualSshValidationError(checked.error, alias, t),
        })
        return
      }
      validatedManual = checked
    }

    setSaving(true)
    try {
      if (tab === 'ssh-config') {
        if (selectedConfigCandidates.length === 0) return
        const { imported } = await api.sshVault.importServers(selectedConfigCandidates, {
          ...(batchGroup.trim() ? { group: batchGroup.trim() } : {}),
          tier: batchProduction ? 'production' : 'standard',
          signIn: 'ssh_config',
        })
        onOpenChange(false)
        onImported(imported.map((s) => s.id))
        return
      }

      if (tab === 'manual' && validatedManual) {
        const groups = manualGroup.trim() ? [manualGroup.trim()] : []
        const input: SshServerUpsertInput = {
          alias: validatedManual.alias,
          host: validatedManual.host,
          port: validatedManual.port,
          username: validatedManual.username,
          groups,
          tier: manualProduction ? 'production' : 'standard',
          jumpServerId: validatedManual.jumpServerId,
          source: 'manual',
          signIn: 'credential',
          credentialId: credentialId || null,
          note: note.trim(),
        }
        const saved = await api.sshVault.upsertServer(input)
        onOpenChange(false)
        onImported([saved.id])
        return
      }

      if (csvParsed.candidates.length === 0) return
      const { imported } = await api.sshVault.importServers(csvParsed.candidates, {
        signIn: 'credential',
        ...(csvCredentialId ? { credentialId: csvCredentialId } : {}),
      })
      onOpenChange(false)
      onImported(imported.map((s) => s.id))
    } catch (error) {
      setSubmitError({ message: formatSshDialogError(error) })
    } finally {
      setSaving(false)
    }
  }

  const handleManualInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (!canSubmit) return
    event.preventDefault()
    void handleSubmit()
  }

  const canSubmit =
    !saving &&
    (tab === 'ssh-config'
      ? configSelectedCount > 0
      : tab === 'manual'
        ? alias.trim().length > 0 && host.trim().length > 0 && username.trim().length > 0
        : csvParsed.candidates.length > 0)

  const submitLabel =
    tab === 'ssh-config'
      ? configSelectedCount > 0
        ? t('sshServers.add.submitCount', { count: configSelectedCount })
        : t('sshServers.add.submitNone')
      : tab === 'manual'
        ? t('sshServers.add.submitOne')
        : csvParsed.candidates.length > 0
          ? t('sshServers.add.submitCount', { count: csvParsed.candidates.length })
          : t('sshServers.add.submitNone')

  const inputClass =
    'h-(--button-height) w-full min-w-0 rounded-lg border border-input bg-card px-2.75 py-1 text-control shadow-field outline-none focus:border-(--control-on) focus:shadow-[0_0_0_3px_var(--control-on-tint)] aria-invalid:border-(--tone-red) aria-invalid:focus:border-(--tone-red)'
  const selectClass =
    'ss-select h-(--button-height) w-full min-w-0 rounded-lg border border-input bg-card px-2.75 py-1 text-control shadow-field outline-none focus-visible:border-(--control-on) focus-visible:shadow-[0_0_0_3px_var(--control-on-tint)] aria-invalid:border-(--tone-red)'

  return (
    <DialogContent className="sm:max-w-[540px]">
      <div className="grid gap-4">
        <DialogHeader>
          <DialogTitle>{t('sshServers.add.title')}</DialogTitle>
          <DialogDescription>
            {tab === 'ssh-config' ? (
              <Trans
                i18nKey="sshServers.add.descConfig"
                ns="settings"
                components={{ code: <code className="ss-code" /> }}
              />
            ) : tab === 'manual' ? (
              t('sshServers.add.descManual')
            ) : (
              t('sshServers.add.descCsv')
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="justify-self-start">
          <SegmentedControl
            value={tab}
            segments={segments}
            onChange={(next) => {
              setTab(next)
              setSubmitError(null)
            }}
            aria-label={t('sshServers.add.title')}
          />
        </div>

        {tab === 'ssh-config' && (
          <div className="grid gap-3.5">
            {!discoverState.done ? (
              <div className="flex items-center justify-center gap-2.5 rounded-xl border border-border-subtle bg-subtle py-10 text-hint text-secondary">
                <TurnDots phase="working" className="size-3.5" />
                <span>{t('sshServers.dialog.discovering')}</span>
              </div>
            ) : discoverState.error ? (
              <div className="k-alert" data-tone="amber">
                <Icon icon={Alert02Icon} size={18} />
                <span className="k-alert__body">
                  <b>{t('sshServers.dialog.discoverFailed')}</b>
                  <small>{discoverState.error}</small>
                </span>
              </div>
            ) : discoverState.candidates.length === 0 ? (
              <div className="rounded-xl border border-border-subtle bg-subtle px-4 py-8 text-center text-hint text-secondary">
                {t('sshServers.dialog.discoverEmpty')}
              </div>
            ) : (
              <>
                <div className="ss-cands">
                  <div className="ss-cands__head">
                    <Checkbox
                      checked={headerChecked}
                      indeterminate={headerIndeterminate}
                      disabled={selectableCandidates.length === 0 || saving}
                      onCheckedChange={toggleAllConfig}
                      aria-label={t('sshServers.bulk.selectAll')}
                    />
                    <span>
                      <b>
                        {t('sshServers.add.selectedOf', {
                          selected: configSelectedCount,
                          total: configTotalCount,
                        })}
                      </b>
                    </span>
                    <span className="ss-cands__src">{configSourceDisplay}</span>
                  </div>

                  <div className="ss-cands__list">
                    {discoverState.candidates.map((item) => {
                      const disabled = Boolean(item.alreadyAdded)
                      const checked = !disabled && selectedAliases.has(item.alias)
                      const dim = disabled || (!checked && Boolean(item.gitOnly))
                      const tag = disabled
                        ? t('sshServers.add.tagAdded')
                        : item.gitOnly
                          ? t('sshServers.status.gitOnly')
                          : item.jumpAlias
                            ? t('sshServers.row.via', { jump: item.jumpAlias })
                            : null
                      return (
                        <label
                          key={item.alias}
                          className="ss-cand"
                          data-dim={dim ? '' : undefined}
                          data-disabled={disabled ? '' : undefined}
                        >
                          <Checkbox
                            checked={checked}
                            disabled={disabled || saving}
                            onCheckedChange={() => toggleAlias(item.alias)}
                          />
                          <span className="ss-cand__text">
                            <b>{item.alias}</b>
                            <small>{formatServerAddress(item)}</small>
                          </span>
                          {tag && <span className="ss-tag">{tag}</span>}
                        </label>
                      )
                    })}
                  </div>
                </div>

                <div className="ss-opts">
                  <span className="ss-opt">
                    <span>{t('sshServers.fields.group')}</span>
                    {creatingBatchGroup ? (
                      <input
                        type="text"
                        autoFocus
                        value={batchGroup}
                        onChange={(e) => setBatchGroup(e.target.value)}
                        onBlur={() => {
                          if (!batchGroup.trim()) setCreatingBatchGroup(false)
                        }}
                        placeholder={t('sshServers.edit.groupPlaceholder')}
                        className="h-7 w-36 rounded-md border border-input bg-card px-2 text-[12.5px] text-foreground outline-none focus:border-(--control-on)"
                      />
                    ) : (
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <button type="button" className="ss-plain" disabled={saving}>
                              <span>{batchGroup || t('sshServers.groups.none')}</span>
                              <Icon icon={ArrowDown01Icon} size={14} />
                            </button>
                          }
                        />
                        <DropdownMenuContent align="start" className="w-[180px]">
                          <DropdownMenuItem onClick={() => setBatchGroup('')}>
                            <span className="ss-mi-text">
                              <b>{t('sshServers.groups.none')}</b>
                            </span>
                            {!batchGroup && <Icon icon={Tick02Icon} size={14} />}
                          </DropdownMenuItem>
                          {allGroups.map((g) => (
                            <DropdownMenuItem key={g} onClick={() => setBatchGroup(g)}>
                              <span className="ss-mi-text">
                                <b>{g}</b>
                              </span>
                              {batchGroup === g && <Icon icon={Tick02Icon} size={14} />}
                            </DropdownMenuItem>
                          ))}
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            onClick={() => {
                              setBatchGroup('')
                              setCreatingBatchGroup(true)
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
                  </span>

                  <label className="ss-opt">
                    <Checkbox
                      checked={batchProduction}
                      disabled={saving}
                      onCheckedChange={(checked) => setBatchProduction(Boolean(checked))}
                    />
                    <span className="ss-opt__on">{t('sshServers.add.markProduction')}</span>
                  </label>
                </div>
              </>
            )}
          </div>
        )}

        {tab === 'manual' && (
          <div className="ss-fields">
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
                  onKeyDown={handleManualInputKeyDown}
                  placeholder="prod-web-01"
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
                  onKeyDown={handleManualInputKeyDown}
                  placeholder="10.0.1.11 or host.example.com"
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
                  onKeyDown={handleManualInputKeyDown}
                  placeholder="deploy"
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
                  onKeyDown={handleManualInputKeyDown}
                  placeholder="22"
                  className={`${inputClass} font-mono tabular-nums`}
                  disabled={saving}
                />
              </label>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="ss-field">
                <span>{t('sshServers.edit.signInWith')}</span>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <button type="button" className={selectClass} disabled={saving}>
                        <span className="truncate">
                          {credentialId
                            ? (credById.get(credentialId)?.name ?? credentialId)
                            : t('sshServers.fields.unboundCredential')}
                        </span>
                        <Icon icon={ArrowDown01Icon} size={14} />
                      </button>
                    }
                  />
                  <DropdownMenuContent align="start" className="w-[240px]">
                    <DropdownMenuItem onClick={() => setCredentialId('')}>
                      <span className="ss-mi-text">
                        <b>{t('sshServers.fields.unboundCredential')}</b>
                      </span>
                      {!credentialId && <Icon icon={Tick02Icon} size={14} />}
                    </DropdownMenuItem>
                    {credentials.map((cred) => (
                      <DropdownMenuItem key={cred.id} onClick={() => setCredentialId(cred.id)}>
                        <Icon
                          icon={
                            cred.authType === 'managed_password'
                              ? SquareLockPasswordIcon
                              : Key01Icon
                          }
                          size={15}
                        />
                        <span className="ss-mi-text">
                          <b>{cred.name}</b>
                          <small>{formatCredentialType(cred, t)}</small>
                        </span>
                        {credentialId === cred.id && <Icon icon={Tick02Icon} size={14} />}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>

              <div className="ss-field">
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
                  <DropdownMenuContent align="start" className="w-[240px]">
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
                    {servers.map((srv) => (
                      <DropdownMenuItem
                        key={srv.id}
                        onClick={() => {
                          setJumpServerId(srv.id)
                          if (submitError) setSubmitError(null)
                        }}
                      >
                        <span className="ss-mi-text">
                          <b>{srv.alias}</b>
                          <small>{formatServerAddress(srv)}</small>
                        </span>
                        {jumpServerId === srv.id && <Icon icon={Tick02Icon} size={14} />}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>

            <div className="ss-two">
              <label className="ss-field">
                <span>{t('sshServers.fields.group')}</span>
                <input
                  type="text"
                  value={manualGroup}
                  onChange={(e) => setManualGroup(e.target.value)}
                  placeholder={t('sshServers.edit.groupPlaceholder')}
                  className={inputClass}
                  disabled={saving}
                />
              </label>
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

            <label className="ss-checkline">
              <Checkbox
                checked={manualProduction}
                disabled={saving}
                onCheckedChange={(checked) => setManualProduction(Boolean(checked))}
              />
              <span>
                <b>{t('sshServers.edit.production')}</b>
                <small>{t('sshServers.edit.productionHint')}</small>
              </span>
            </label>
          </div>
        )}

        {tab === 'csv' && (
          <div className="ss-fields">
            <label className="ss-field">
              <span>{t('sshServers.dialog.csvHelp')}</span>
              <textarea
                rows={5}
                value={csvText}
                onChange={(e) => {
                  setCsvText(e.target.value)
                  if (submitError) setSubmitError(null)
                }}
                placeholder={CSV_PLACEHOLDER}
                disabled={saving}
                className="w-full min-w-0 rounded-lg border border-input bg-card p-2.5 font-mono text-[12px] text-foreground shadow-field outline-none focus:border-(--control-on) focus:shadow-[0_0_0_3px_var(--control-on-tint)]"
              />
            </label>

            <div className="ss-field">
              <span>{t('sshServers.dialog.csvBindCredential')}</span>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <button type="button" className={selectClass} disabled={saving}>
                      <span className="truncate">
                        {csvCredentialId
                          ? (credById.get(csvCredentialId)?.name ?? csvCredentialId)
                          : t('sshServers.fields.unboundCredential')}
                      </span>
                      <Icon icon={ArrowDown01Icon} size={14} />
                    </button>
                  }
                />
                <DropdownMenuContent align="start" className="w-[260px]">
                  <DropdownMenuItem onClick={() => setCsvCredentialId('')}>
                    <span className="ss-mi-text">
                      <b>{t('sshServers.fields.unboundCredential')}</b>
                    </span>
                    {!csvCredentialId && <Icon icon={Tick02Icon} size={14} />}
                  </DropdownMenuItem>
                  {credentials.map((cred) => (
                    <DropdownMenuItem key={cred.id} onClick={() => setCsvCredentialId(cred.id)}>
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
                      {csvCredentialId === cred.id && <Icon icon={Tick02Icon} size={14} />}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            {csvParsed.errors.length > 0 && (
              <div className="k-alert" data-tone="red">
                <Icon icon={Alert02Icon} size={16} />
                <span className="k-alert__body">
                  {csvParsed.errors.slice(0, 4).map((err) => {
                    const reason = err.aliasError
                      ? t(`sshServers.aliasError.${err.aliasError}`, { max: MAX_SSH_ALIAS_CHARS })
                      : err.reason
                    return (
                      <small key={`${err.line}-${err.reason}`}>
                        Line {err.line}: {reason}
                      </small>
                    )
                  })}
                </span>
              </div>
            )}

            {csvParsed.candidates.length > 0 && (
              <div className="rounded-xl border border-border-subtle bg-(--success-tint) px-3 py-2 text-hint">
                <div className="flex items-center gap-1.5 font-medium text-(--success)">
                  <Icon icon={CheckmarkCircle02Icon} size={14} />
                  <span>
                    {t('sshServers.dialog.csvReady', { count: csvParsed.candidates.length })}
                  </span>
                </div>
              </div>
            )}
          </div>
        )}

        {submitError && (
          <div className="k-alert ss-form-error" data-tone="red" role="alert">
            <Icon icon={Alert02Icon} size={16} />
            <span className="k-alert__body">
              <small>{submitError.message}</small>
            </span>
          </div>
        )}

        <div className="ss-dialog-footer">
          <span className="ss-foot-note">{t('sshServers.add.footNote')}</span>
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
              type="button"
              variant="primary"
              size="md"
              loading={saving}
              disabled={!canSubmit}
              onClick={() => void handleSubmit()}
            >
              {submitLabel}
            </SetButton>
          </div>
        </div>
      </div>
    </DialogContent>
  )
}
