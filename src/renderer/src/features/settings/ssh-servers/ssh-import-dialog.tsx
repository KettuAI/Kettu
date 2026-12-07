// Add/Edit Managed SSH Server modal with 3 import modes:
//   1. From ~/.ssh/config (discover host aliases & ProxyJump with bulk attribute binding)
//   2. Manual (create or edit a single host, jump host, groups, tier, credential & note)
//   3. Batch CSV (paste multi-line CSV with live preview & validation)

import { useEffect, useId, useMemo, useState } from 'react'
import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  ServerStack02Icon,
  Shield01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  MAX_SSH_ALIAS_CHARS,
  parseSshCsvBatch,
  validateSshAlias,
  type ManagedSshServer,
  type SshCredentialMeta,
  type SshImportCandidate,
  type SshServerTier,
  type SshServerUpsertInput,
} from '@shared/ssh-vault'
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
import { cn } from '@renderer/lib/utils'
import { useHostScope } from '@renderer/stores/host-scope'
import { SshSelect, type SshSelectOption } from './ssh-select'

type ImportTab = 'ssh-config' | 'manual' | 'csv'

const CSV_PLACEHOLDER = `prod-web-01, deploy@10.0.1.11:22, prod-web, production
prod-web-02, deploy@10.0.1.12:22, prod-web, production
staging-api-01, ubuntu@10.0.2.21, staging, standard`

export function SshImportDialog({
  open,
  editing,
  servers,
  credentials,
  onOpenChange,
  onImported,
}: {
  open: boolean
  editing: ManagedSshServer | null
  servers: ManagedSshServer[]
  credentials: SshCredentialMeta[]
  onOpenChange: (open: boolean) => void
  onImported: (serverIds: string[], autoProbe: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <SshImportDialogContent
          key={editing?.id ?? 'new'}
          editing={editing}
          servers={servers}
          credentials={credentials}
          onOpenChange={onOpenChange}
          onImported={onImported}
        />
      )}
    </Dialog>
  )
}

function SshImportDialogContent({
  editing,
  servers,
  credentials,
  onOpenChange,
  onImported,
}: {
  editing: ManagedSshServer | null
  servers: ManagedSshServer[]
  credentials: SshCredentialMeta[]
  onOpenChange: (open: boolean) => void
  onImported: (serverIds: string[], autoProbe: boolean) => void
}) {
  const { t } = useTranslation('settings')
  const { api } = useHostScope()
  const fieldIdPrefix = useId()

  const defaultCred = credentials[0]?.id ?? ''
  const [tab, setTab] = useState<ImportTab>(editing ? 'manual' : 'ssh-config')
  const [saving, setSaving] = useState(false)
  const [autoProbe, setAutoProbe] = useState(!editing)

  // --- ~/.ssh/config discovery state ---
  const [discoverState, setDiscoverState] = useState<{
    done: boolean
    error: string | null
    candidates: SshImportCandidate[]
  }>({ done: Boolean(editing), error: null, candidates: [] })
  const [selectedAliases, setSelectedAliases] = useState<Set<string>>(() => new Set())
  const [batchGroup, setBatchGroup] = useState('')
  const [batchTier, setBatchTier] = useState<SshServerTier>('standard')
  const [batchCredentialId, setBatchCredentialId] = useState(defaultCred)

  // --- Manual form state ---
  const [alias, setAlias] = useState(editing?.alias ?? '')
  const [host, setHost] = useState(editing?.host ?? '')
  const [port, setPort] = useState(String(editing?.port ?? 22))
  const [username, setUsername] = useState(editing?.username ?? 'root')
  const [groupsText, setGroupsText] = useState(editing?.groups.join(', ') ?? '')
  const [tier, setTier] = useState<SshServerTier>(editing?.tier ?? 'standard')
  const [jumpServerId, setJumpServerId] = useState(editing?.jumpServerId ?? '')
  const [credentialId, setCredentialId] = useState(
    editing?.credentialId ?? (editing ? '' : defaultCred),
  )
  const [note, setNote] = useState(editing?.note ?? '')

  // --- CSV state ---
  const [csvText, setCsvText] = useState('')
  const [csvCredentialId, setCsvCredentialId] = useState(defaultCred)
  const existingAliases = useMemo(
    () => new Set(servers.map((s) => s.alias.toLowerCase())),
    [servers],
  )
  const csvParsed = useMemo(
    () => parseSshCsvBatch(csvText, existingAliases),
    [csvText, existingAliases],
  )

  useEffect(() => {
    if (editing) return
    let cancelled = false
    void api.sshVault
      .discoverConfig()
      .then((res) => {
        if (cancelled) return
        if (res.state === 'ok') {
          setDiscoverState({ done: true, error: null, candidates: res.candidates })
          setSelectedAliases(
            new Set(res.candidates.filter((c) => !c.alreadyAdded).map((c) => c.alias)),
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
  }, [editing, api])

  const jumpOptions = useMemo(() => servers.filter((s) => s.id !== editing?.id), [servers, editing])
  const tierOptions = useMemo<SshSelectOption<SshServerTier>[]>(
    () => [
      { value: 'standard', label: t('sshServers.tier.standard') },
      { value: 'production', label: t('sshServers.tier.production') },
    ],
    [t],
  )
  const credentialOptions = useMemo<SshSelectOption[]>(
    () => [
      { value: '', label: t('sshServers.fields.unboundCredential') },
      ...credentials.map((cred) => ({ value: cred.id, label: cred.name })),
    ],
    [credentials, t],
  )
  const jumpHostOptions = useMemo<SshSelectOption[]>(
    () => [
      { value: '', label: t('sshServers.fields.noJumpHost') },
      ...jumpOptions.map((srv) => ({ value: srv.id, label: `${srv.alias} (${srv.host})` })),
    ],
    [jumpOptions, t],
  )

  const toggleAlias = (name: string): void => {
    setSelectedAliases((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  const handleSubmit = async (): Promise<void> => {
    if (tab === 'manual') {
      const trimmedAlias = alias.trim()
      const aliasError = validateSshAlias(trimmedAlias)
      if (aliasError) {
        toast(t(`sshServers.aliasError.${aliasError}`, { max: MAX_SSH_ALIAS_CHARS }))
        return
      }
      const duplicate = servers.some(
        (s) => s.id !== editing?.id && s.alias.toLowerCase() === trimmedAlias.toLowerCase(),
      )
      if (duplicate) {
        toast(t('sshServers.aliasError.duplicate', { alias: trimmedAlias }))
        return
      }
    }

    setSaving(true)
    try {
      if (tab === 'manual') {
        const parsedPort = Number(port)
        const groups = groupsText
          .split(/[,\s]+/)
          .map((g) => g.trim())
          .filter(Boolean)
        const input: SshServerUpsertInput = {
          ...(editing ? { id: editing.id } : {}),
          alias: alias.trim(),
          host: host.trim(),
          port: Number.isInteger(parsedPort) ? parsedPort : 22,
          username: username.trim(),
          groups,
          tier,
          jumpServerId: jumpServerId || null,
          credentialId: credentialId || null,
          note: note.trim(),
        }
        const saved = await api.sshVault.upsertServer(input)
        toast(editing ? t('sshServers.toast.serverUpdated') : t('sshServers.toast.serverAdded'))
        onOpenChange(false)
        onImported([saved.id], autoProbe && !saved.hostKey)
        return
      }

      if (tab === 'ssh-config') {
        const chosen = discoverState.candidates.filter(
          (c) => !c.alreadyAdded && selectedAliases.has(c.alias),
        )
        if (chosen.length === 0) return
        const { imported, skipped } = await api.sshVault.importServers(chosen, {
          ...(batchGroup.trim() ? { group: batchGroup.trim() } : {}),
          tier: batchTier,
          ...(batchCredentialId ? { credentialId: batchCredentialId } : {}),
        })
        toast(t('sshServers.toast.imported', { count: imported.length, skipped: skipped.length }))
        onOpenChange(false)
        onImported(
          imported.map((s) => s.id),
          autoProbe && imported.length > 0,
        )
        return
      }

      if (csvParsed.candidates.length === 0) return
      const { imported, skipped } = await api.sshVault.importServers(csvParsed.candidates, {
        ...(csvCredentialId ? { credentialId: csvCredentialId } : {}),
      })
      toast(t('sshServers.toast.imported', { count: imported.length, skipped: skipped.length }))
      onOpenChange(false)
      onImported(
        imported.map((s) => s.id),
        autoProbe && imported.length > 0,
      )
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  const canSubmit =
    !saving &&
    (tab === 'manual'
      ? alias.trim().length > 0 && host.trim().length > 0 && username.trim().length > 0
      : tab === 'ssh-config'
        ? discoverState.candidates.some((c) => !c.alreadyAdded && selectedAliases.has(c.alias))
        : csvParsed.candidates.length > 0)

  return (
    <DialogContent className="sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <HugeiconsIcon icon={ServerStack02Icon} size={18} strokeWidth={1.8} />
          <span>
            {editing ? t('sshServers.dialog.editTitle') : t('sshServers.dialog.addTitle')}
          </span>
        </DialogTitle>
        <DialogDescription>{t('sshServers.dialog.description')}</DialogDescription>
      </DialogHeader>

      {!editing && (
        <div className="inline-grid grid-cols-3 rounded-xl bg-subtle p-1 text-hint font-medium">
          {(['ssh-config', 'manual', 'csv'] as const).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={cn(
                'rounded-lg px-3 py-1.5 transition-colors',
                tab === key
                  ? 'bg-surface text-foreground shadow-sm'
                  : 'text-secondary hover:text-foreground',
              )}
            >
              {t(`sshServers.dialog.tabs.${key}`)}
            </button>
          ))}
        </div>
      )}

      <div className="max-h-[58vh] overflow-y-auto pr-1">
        {tab === 'ssh-config' && !editing && (
          <div className="flex flex-col gap-3">
            {!discoverState.done ? (
              <div className="flex items-center justify-center gap-2.5 rounded-xl border border-border-subtle bg-subtle py-8 text-hint text-secondary">
                <TurnDots phase="working" className="size-3.5" />
                <span>{t('sshServers.dialog.discovering')}</span>
              </div>
            ) : discoverState.error ? (
              <div className="rounded-xl border border-border-subtle bg-(--warning-tint) p-3 text-hint text-(--warning)">
                <p className="font-medium">{t('sshServers.dialog.discoverFailed')}</p>
                <p className="mt-0.5 opacity-90">{discoverState.error}</p>
              </div>
            ) : discoverState.candidates.length === 0 ? (
              <div className="rounded-xl border border-border-subtle bg-subtle p-6 text-center text-hint text-secondary">
                {t('sshServers.dialog.discoverEmpty')}
              </div>
            ) : (
              <>
                <div className="divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-default bg-surface">
                  {discoverState.candidates.map((item) => {
                    const disabled = Boolean(item.alreadyAdded)
                    const checked = !disabled && selectedAliases.has(item.alias)
                    return (
                      <label
                        key={item.alias}
                        className={cn(
                          'flex items-center gap-2.5 px-3 py-2 text-hint',
                          disabled ? 'opacity-55' : 'cursor-pointer hover:bg-hover',
                        )}
                      >
                        <input
                          type="checkbox"
                          disabled={disabled}
                          checked={checked}
                          onChange={() => toggleAlias(item.alias)}
                          className="size-4 rounded border-border-strong accent-(--focus)"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-medium text-foreground">
                              {item.alias}
                            </span>
                            {item.jumpAlias && (
                              <span className="rounded bg-subtle px-1.5 py-0.5 font-mono text-[11px] text-secondary">
                                via {item.jumpAlias}
                              </span>
                            )}
                            {disabled && (
                              <span className="ml-auto text-[11px] text-tertiary">
                                {t('sshServers.dialog.alreadyAdded')}
                              </span>
                            )}
                          </div>
                          <p className="font-mono text-[11px] text-secondary">
                            {item.username}@{item.host}:{item.port}
                          </p>
                        </div>
                      </label>
                    )
                  })}
                </div>

                <div className="grid grid-cols-1 gap-2.5 rounded-xl border border-border-subtle bg-subtle p-3 sm:grid-cols-3">
                  <label className="flex flex-col gap-1 text-hint">
                    <span className="font-medium text-secondary">
                      {t('sshServers.fields.group')}
                    </span>
                    <input
                      type="text"
                      value={batchGroup}
                      onChange={(e) => setBatchGroup(e.target.value)}
                      placeholder="prod-web"
                      className="h-8 rounded-lg border border-border-default bg-surface px-2.5 text-ui text-foreground outline-none focus:border-(--focus)"
                    />
                  </label>
                  <div className="flex min-w-0 flex-col gap-1 text-hint">
                    <label
                      htmlFor={`${fieldIdPrefix}-batch-tier`}
                      className="font-medium text-secondary"
                    >
                      {t('sshServers.fields.tier')}
                    </label>
                    <SshSelect
                      id={`${fieldIdPrefix}-batch-tier`}
                      value={batchTier}
                      options={tierOptions}
                      onValueChange={setBatchTier}
                      ariaLabel={t('sshServers.fields.tier')}
                      disabled={saving}
                      triggerClassName="w-full text-ui text-foreground"
                    />
                  </div>
                  <div className="flex min-w-0 flex-col gap-1 text-hint">
                    <label
                      htmlFor={`${fieldIdPrefix}-batch-cred`}
                      className="font-medium text-secondary"
                    >
                      {t('sshServers.fields.credential')}
                    </label>
                    <SshSelect
                      id={`${fieldIdPrefix}-batch-cred`}
                      value={batchCredentialId}
                      options={credentialOptions}
                      onValueChange={setBatchCredentialId}
                      ariaLabel={t('sshServers.fields.credential')}
                      disabled={saving}
                      triggerClassName="w-full text-ui text-foreground"
                    />
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {tab === 'manual' && (
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-hint">
                <span className="font-medium text-secondary">{t('sshServers.fields.alias')}</span>
                <input
                  type="text"
                  value={alias}
                  onChange={(e) => setAlias(e.target.value)}
                  placeholder={t('sshServers.fields.aliasPlaceholder', {
                    max: MAX_SSH_ALIAS_CHARS,
                  })}
                  className="h-8.5 rounded-lg border border-border-default bg-surface px-2.5 font-mono text-ui text-foreground outline-none focus:border-(--focus)"
                />
              </label>
              <label className="flex flex-col gap-1 text-hint">
                <span className="font-medium text-secondary">{t('sshServers.fields.host')}</span>
                <input
                  type="text"
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                  placeholder="10.0.1.11 or host.example.com"
                  className="h-8.5 rounded-lg border border-border-default bg-surface px-2.5 font-mono text-ui text-foreground outline-none focus:border-(--focus)"
                />
              </label>
              <label className="flex flex-col gap-1 text-hint">
                <span className="font-medium text-secondary">
                  {t('sshServers.fields.username')}
                </span>
                <input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="deploy"
                  className="h-8.5 rounded-lg border border-border-default bg-surface px-2.5 font-mono text-ui text-foreground outline-none focus:border-(--focus)"
                />
              </label>
              <label className="flex flex-col gap-1 text-hint">
                <span className="font-medium text-secondary">{t('sshServers.fields.port')}</span>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                  className="h-8.5 rounded-lg border border-border-default bg-surface px-2.5 font-mono text-ui text-foreground tabular-nums outline-none focus:border-(--focus)"
                />
              </label>
              <div className="flex min-w-0 flex-col gap-1 text-hint">
                <label
                  htmlFor={`${fieldIdPrefix}-manual-cred`}
                  className="font-medium text-secondary"
                >
                  {t('sshServers.fields.credential')}
                </label>
                <SshSelect
                  id={`${fieldIdPrefix}-manual-cred`}
                  value={credentialId}
                  options={credentialOptions}
                  onValueChange={setCredentialId}
                  ariaLabel={t('sshServers.fields.credential')}
                  disabled={saving}
                  triggerClassName="w-full data-[size=default]:h-8.5 text-ui text-foreground"
                />
              </div>
              <div className="flex min-w-0 flex-col gap-1 text-hint">
                <label
                  htmlFor={`${fieldIdPrefix}-manual-jump`}
                  className="font-medium text-secondary"
                >
                  {t('sshServers.fields.jumpHost')}
                </label>
                <SshSelect
                  id={`${fieldIdPrefix}-manual-jump`}
                  value={jumpServerId}
                  options={jumpHostOptions}
                  onValueChange={setJumpServerId}
                  ariaLabel={t('sshServers.fields.jumpHost')}
                  disabled={saving}
                  triggerClassName="w-full data-[size=default]:h-8.5 text-ui text-foreground"
                />
              </div>
            </div>

            <div className="flex flex-col gap-1.5 text-hint">
              <span className="font-medium text-secondary">{t('sshServers.fields.tier')}</span>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setTier('standard')}
                  className={cn(
                    'flex flex-col items-start gap-0.5 rounded-xl border p-3 text-left transition-colors',
                    tier === 'standard'
                      ? 'border-(--focus) bg-subtle'
                      : 'border-border-default bg-surface hover:bg-hover',
                  )}
                >
                  <span className="text-ui font-medium text-foreground">
                    {t('sshServers.tier.standard')}
                  </span>
                  <span className="text-[12px] text-secondary">
                    {t('sshServers.tier.standardDesc')}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setTier('production')}
                  className={cn(
                    'flex flex-col items-start gap-0.5 rounded-xl border p-3 text-left transition-colors',
                    tier === 'production'
                      ? 'border-(--danger) bg-(--danger-tint)'
                      : 'border-border-default bg-surface hover:bg-hover',
                  )}
                >
                  <span className="flex items-center gap-1.5 text-ui font-medium text-(--danger)">
                    <HugeiconsIcon icon={Shield01Icon} size={14} strokeWidth={1.9} />
                    {t('sshServers.tier.production')}
                  </span>
                  <span className="text-[12px] text-secondary">
                    {t('sshServers.tier.productionDesc')}
                  </span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-hint">
                <span className="font-medium text-secondary">{t('sshServers.fields.groups')}</span>
                <input
                  type="text"
                  value={groupsText}
                  onChange={(e) => setGroupsText(e.target.value)}
                  placeholder="prod-web, eu-west"
                  className="h-8.5 rounded-lg border border-border-default bg-surface px-2.5 text-ui text-foreground outline-none focus:border-(--focus)"
                />
              </label>
              <label className="flex flex-col gap-1 text-hint">
                <span className="font-medium text-secondary">{t('sshServers.fields.note')}</span>
                <input
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder={t('sshServers.fields.notePlaceholder')}
                  className="h-8.5 rounded-lg border border-border-default bg-surface px-2.5 text-ui text-foreground outline-none focus:border-(--focus)"
                />
              </label>
            </div>
          </div>
        )}

        {tab === 'csv' && !editing && (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1 text-hint">
              <span className="font-medium text-secondary">{t('sshServers.dialog.csvHelp')}</span>
              <textarea
                rows={5}
                value={csvText}
                onChange={(e) => setCsvText(e.target.value)}
                placeholder={CSV_PLACEHOLDER}
                className="rounded-xl border border-border-default bg-(--bg-code-block) p-3 font-mono text-[12px] text-foreground outline-none focus:border-(--focus)"
              />
            </div>

            <div className="flex min-w-0 flex-col gap-1 text-hint">
              <label htmlFor={`${fieldIdPrefix}-csv-cred`} className="font-medium text-secondary">
                {t('sshServers.dialog.csvBindCredential')}
              </label>
              <SshSelect
                id={`${fieldIdPrefix}-csv-cred`}
                value={csvCredentialId}
                options={credentialOptions}
                onValueChange={setCsvCredentialId}
                ariaLabel={t('sshServers.dialog.csvBindCredential')}
                disabled={saving}
                triggerClassName="w-full data-[size=default]:h-8.5 text-ui text-foreground"
              />
            </div>

            {csvParsed.errors.length > 0 && (
              <div className="rounded-xl border border-(--danger-border) bg-(--danger-tint) p-2.5 text-[12px] text-(--danger)">
                {csvParsed.errors.slice(0, 5).map((err) => {
                  const reason = err.aliasError
                    ? t(`sshServers.aliasError.${err.aliasError}`, { max: MAX_SSH_ALIAS_CHARS })
                    : err.reason
                  return (
                    <div key={`${err.line}-${err.reason}`} className="flex items-center gap-1.5">
                      <HugeiconsIcon
                        icon={Alert02Icon}
                        size={13}
                        strokeWidth={1.9}
                        className="shrink-0"
                      />
                      <span>
                        Line {err.line}: {reason}
                      </span>
                    </div>
                  )
                })}
              </div>
            )}

            {csvParsed.candidates.length > 0 && (
              <div className="rounded-xl border border-border-subtle bg-(--success-tint) p-2.5 text-hint">
                <div className="flex items-center gap-1.5 font-medium text-(--success)">
                  <HugeiconsIcon icon={CheckmarkCircle02Icon} size={14} strokeWidth={1.9} />
                  <span>
                    {t('sshServers.dialog.csvReady', { count: csvParsed.candidates.length })}
                  </span>
                </div>
                <div className="mt-1.5 max-h-32 overflow-y-auto font-mono text-[11px] text-secondary">
                  {csvParsed.candidates.slice(0, 12).map((c) => (
                    <div key={c.alias} className="flex items-center gap-2 py-0.5">
                      <span className="font-semibold text-foreground">{c.alias}</span>
                      <span>
                        {c.username}@{c.host}:{c.port}
                      </span>
                      {c.tier === 'production' && (
                        <span className="rounded bg-(--danger-tint) px-1 text-(--danger)">
                          PROD
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <DialogFooter className="items-center justify-between gap-2 sm:justify-between">
        {!editing ? (
          <label className="flex cursor-pointer items-center gap-2 text-hint text-secondary">
            <input
              type="checkbox"
              checked={autoProbe}
              onChange={(e) => setAutoProbe(e.target.checked)}
              className="size-3.5 rounded border-border-strong accent-(--focus)"
            />
            <span>{t('sshServers.dialog.autoProbe')}</span>
          </label>
        ) : (
          <span />
        )}
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="dialog" onClick={() => onOpenChange(false)}>
            {t('sshServers.actions.cancel')}
          </Button>
          <Button
            type="button"
            size="dialog"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
          >
            {saving ? (
              <TurnDots phase="working" className="size-3" />
            ) : (
              <HugeiconsIcon icon={Tick02Icon} size={14} strokeWidth={2} />
            )}
            <span>{editing ? t('sshServers.actions.save') : t('sshServers.actions.import')}</span>
          </Button>
        </div>
      </DialogFooter>
    </DialogContent>
  )
}
