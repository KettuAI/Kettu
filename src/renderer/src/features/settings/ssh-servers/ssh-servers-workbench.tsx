// Settings › SSH Servers workbench components: master switch, filter/bulk toolbar, server list,
// and live session lease management.

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Add01Icon,
  Alert02Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Copy01Icon,
  Delete02Icon,
  Edit02Icon,
  File02Icon,
  Globe02Icon,
  Key01Icon,
  Link01Icon,
  RefreshIcon,
  Search01Icon,
  ServerStack02Icon,
  Shield01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type {
  ManagedSshServer,
  SshAccessLease,
  SshPortForward,
  SshServerTier,
  SshTestResult,
} from '@shared/ssh-vault'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from '@renderer/components/ui/toast'
import { openLinkIn } from '@renderer/features/session/open-link'
import {
  canOpenForwardInBuiltInBrowser,
  formatForwardRemoteTarget,
} from '@renderer/features/session/ssh-forwards-model'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { useHostScope } from '@renderer/stores/host-scope'
import { refreshSshVault, useHostSshState } from '@renderer/stores/ssh-vault'
import { openSettingsItem } from '@renderer/stores/view'
import { SshFingerprintDialog } from './ssh-fingerprint-dialog'
import { SshImportDialog } from './ssh-import-dialog'
import { SshSelect, type SshSelectOption } from './ssh-select'

function formatRemaining(expiresAt: number | null, now: number, sessionLabel: string): string {
  if (expiresAt === null) return sessionLabel
  const diffSec = Math.max(0, Math.floor((expiresAt - now) / 1000))
  const mins = Math.floor(diffSec / 60)
  const secs = diffSec % 60
  if (mins >= 60) return `${Math.floor(mins / 60)}h ${mins % 60}m`
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, '0')}s`
  return `${secs}s`
}

export function SshMasterSwitch() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const { snapshot, loading } = useHostSshState(scope.hostId)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void refreshSshVault(scope)
  }, [scope])

  const enabled = snapshot?.enabled ?? false

  const toggle = async (next: boolean): Promise<void> => {
    setBusy(true)
    try {
      await scope.api.sshVault.setEnabled(next)
      if (!next) {
        toast(t('sshServers.toast.disabledDisconnected'))
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Switch
      checked={enabled}
      disabled={busy || (loading && !snapshot)}
      onCheckedChange={(checked) => void toggle(checked)}
      aria-label={t('sshServers.enabled.name')}
    />
  )
}

export function SshServersWorkbench() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const { snapshot, leases, forwards, loaded, loading, error } = useHostSshState(scope.hostId)

  const servers = useMemo(() => snapshot?.servers ?? [], [snapshot])
  const credentials = useMemo(() => snapshot?.credentials ?? [], [snapshot])
  const credById = useMemo(() => new Map(credentials.map((c) => [c.id, c])), [credentials])
  const serverById = useMemo(() => new Map(servers.map((s) => [s.id, s])), [servers])

  const [search, setSearch] = useState('')
  const [groupFilter, setGroupFilter] = useState<string>('all')
  const [tierFilter, setTierFilter] = useState<'all' | SshServerTier>('all')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())

  // Modals
  const [importOpen, setImportOpen] = useState(false)
  const [editingServer, setEditingServer] = useState<ManagedSshServer | null>(null)
  const [probeOpen, setProbeOpen] = useState(false)
  const [probing, setProbing] = useState(false)
  const [probeResults, setProbeResults] = useState<SshTestResult[]>([])
  const [trustSaving, setTrustSaving] = useState(false)

  // Bulk action dialogs
  const [bulkMode, setBulkMode] = useState<'group' | 'credential' | null>(null)
  const [bulkGroupInput, setBulkGroupInput] = useState('')
  const [bulkCredInput, setBulkCredInput] = useState('')
  const [bulkBusy, setBulkBusy] = useState(false)

  // Live countdown ticker when active leases exist
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (leases.length === 0) return
    const timer = window.setInterval(() => setNow(Date.now()), 5_000)
    return () => window.clearInterval(timer)
  }, [leases.length])

  const allGroups = useMemo(() => {
    const set = new Set<string>()
    for (const s of servers) {
      for (const g of s.groups) set.add(g)
    }
    return [...set].sort()
  }, [servers])

  const groupFilterOptions = useMemo<SshSelectOption[]>(
    () => [
      { value: 'all', label: t('sshServers.filter.allGroups') },
      ...allGroups.filter((g) => g !== 'all').map((g) => ({ value: g, label: g })),
    ],
    [allGroups, t],
  )

  const credentialOptions = useMemo<SshSelectOption[]>(
    () => [
      { value: '', label: t('sshServers.fields.unboundCredential') },
      ...credentials.map((cred) => ({ value: cred.id, label: cred.name })),
    ],
    [credentials, t],
  )

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return servers.filter((s) => {
      if (tierFilter !== 'all' && s.tier !== tierFilter) return false
      if (groupFilter !== 'all' && !s.groups.includes(groupFilter)) return false
      if (q) {
        const hay =
          `${s.alias} ${s.host} ${s.username} ${s.groups.join(' ')} ${s.note}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [servers, search, groupFilter, tierFilter])

  const activeSelection = useMemo(
    () => new Set([...selectedIds].filter((id) => serverById.has(id))),
    [selectedIds, serverById],
  )

  const leasedServerIds = useMemo(() => {
    const set = new Set<string>()
    for (const lease of leases) {
      for (const id of lease.serverIds) set.add(id)
    }
    return set
  }, [leases])

  const runProbe = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return
      setProbeResults([])
      setProbing(true)
      setProbeOpen(true)
      try {
        const results = await scope.request('ssh.probeServers', { serverIds: ids })
        setProbeResults(results)
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err))
        setProbeOpen(false)
      } finally {
        setProbing(false)
      }
    },
    [scope],
  )

  const handleTrustHostKeys = async (
    entries: { serverId: string; algorithm: string; fingerprint: string }[],
  ): Promise<void> => {
    setTrustSaving(true)
    try {
      await scope.api.sshVault.trustHostKeys(entries)
      toast(t('sshServers.toast.trusted', { count: entries.length }))
      setProbeOpen(false)
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err))
    } finally {
      setTrustSaving(false)
    }
  }

  const toggleOne = (id: string): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleAllVisible = (): void => {
    const allSelected = filtered.length > 0 && filtered.every((s) => activeSelection.has(s.id))
    if (allSelected) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(filtered.map((s) => s.id)))
    }
  }

  const handleBulkTier = async (tier: SshServerTier): Promise<void> => {
    const ids = [...activeSelection]
    if (ids.length === 0) return
    setBulkBusy(true)
    try {
      await scope.api.sshVault.bulkUpdateServers(ids, { tier })
      toast(t('sshServers.toast.bulkUpdated', { count: ids.length }))
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err))
    } finally {
      setBulkBusy(false)
    }
  }

  const handleBulkDialogApply = async (): Promise<void> => {
    const ids = [...activeSelection]
    if (ids.length === 0) return
    setBulkBusy(true)
    try {
      if (bulkMode === 'group') {
        const trimmed = bulkGroupInput.trim()
        if (!trimmed) return
        await scope.api.sshVault.bulkUpdateServers(ids, { addGroup: trimmed })
      } else if (bulkMode === 'credential') {
        await scope.api.sshVault.bulkUpdateServers(ids, {
          credentialId: bulkCredInput || null,
        })
      }
      toast(t('sshServers.toast.bulkUpdated', { count: ids.length }))
      setBulkMode(null)
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err))
    } finally {
      setBulkBusy(false)
    }
  }

  const handleDeleteServers = async (ids: string[]): Promise<void> => {
    if (ids.length === 0) return
    try {
      await scope.api.sshVault.deleteServers(ids)
      setSelectedIds((prev) => {
        const next = new Set(prev)
        for (const id of ids) next.delete(id)
        return next
      })
      toast(t('sshServers.toast.removed', { count: ids.length }))
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err))
    }
  }

  const handleRevokeLease = async (lease?: SshAccessLease): Promise<void> => {
    try {
      await scope.request('ssh.revokeLease', lease ? { leaseId: lease.id } : {})
      toast(lease ? t('sshServers.toast.leaseRevoked') : t('sshServers.toast.allLeasesRevoked'))
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err))
    }
  }

  const canPreviewForward = canOpenForwardInBuiltInBrowser(scope.hostId, isWeb)

  const handleOpenForward = (forward: SshPortForward): void => {
    if (canPreviewForward) {
      openLinkIn(forward.previewUrl, 'session', forward.sessionId)
      return
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(forward.previewUrl).then(
        () => toast(t('sshServers.toast.forwardCopied', { url: forward.previewUrl })),
        (err: unknown) => toast(err instanceof Error ? err.message : String(err)),
      )
    }
  }

  const handleStopForward = async (forward?: SshPortForward): Promise<void> => {
    try {
      await scope.request('ssh.stopForward', forward ? { id: forward.id } : { all: true })
      toast(
        forward ? t('sshServers.toast.forwardStopped') : t('sshServers.toast.allForwardsStopped'),
      )
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err))
    }
  }

  const unverifiedCount = servers.filter((s) => !s.hostKey).length
  const allVisibleChecked = filtered.length > 0 && filtered.every((s) => activeSelection.has(s.id))

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="dialog"
            onClick={() => openSettingsItem('ssh-servers', 'credentials')}
          >
            <HugeiconsIcon icon={Key01Icon} size={14} strokeWidth={1.8} />
            <span>
              {t('sshServers.actions.credentials')}
              {credentials.length > 0 ? ` (${credentials.length})` : ''}
            </span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="dialog"
            onClick={() => openSettingsItem('ssh-servers', 'audit')}
          >
            <HugeiconsIcon icon={File02Icon} size={14} strokeWidth={1.8} />
            <span>{t('sshServers.actions.auditLog')}</span>
          </Button>
          {unverifiedCount > 0 && (
            <Button
              type="button"
              variant="outline"
              size="dialog"
              onClick={() => void runProbe(servers.filter((s) => !s.hostKey).map((s) => s.id))}
            >
              <HugeiconsIcon icon={Shield01Icon} size={14} strokeWidth={1.8} />
              <span>{t('sshServers.actions.verifyUnverified', { count: unverifiedCount })}</span>
            </Button>
          )}
        </div>

        <Button
          type="button"
          size="dialog"
          onClick={() => {
            setEditingServer(null)
            setImportOpen(true)
          }}
        >
          <HugeiconsIcon icon={Add01Icon} size={14} strokeWidth={2} />
          <span>{t('sshServers.actions.addServers')}</span>
        </Button>
      </div>

      {error && (
        <div className="rounded-xl border border-(--danger-border) bg-(--danger-tint) px-3.5 py-2.5 text-hint text-(--danger)">
          {error}
        </div>
      )}

      {servers.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-48 flex-1">
            <HugeiconsIcon
              icon={Search01Icon}
              size={14}
              strokeWidth={1.8}
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-tertiary"
            />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('sshServers.filter.searchPlaceholder')}
              className="h-8 w-full rounded-lg border border-border-default bg-surface pr-2.5 pl-8 text-hint text-foreground outline-none focus:border-(--focus)"
            />
          </div>

          <SshSelect
            value={groupFilter}
            options={groupFilterOptions}
            onValueChange={setGroupFilter}
            ariaLabel={t('sshServers.fields.group')}
            triggerClassName="min-w-28 max-w-48 text-hint text-foreground"
          />

          <div className="inline-flex rounded-lg bg-subtle p-0.5 text-[12px] font-medium">
            {(['all', 'standard', 'production'] as const).map((tier) => (
              <button
                key={tier}
                type="button"
                onClick={() => setTierFilter(tier)}
                className={cn(
                  'rounded-md px-2.5 py-1 transition-colors',
                  tierFilter === tier
                    ? 'bg-surface text-foreground shadow-sm'
                    : 'text-secondary hover:text-foreground',
                )}
              >
                {t(`sshServers.filter.tier.${tier}`)}
              </button>
            ))}
          </div>
        </div>
      )}

      {activeSelection.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border-strong bg-subtle px-3 py-2 text-hint">
          <span className="font-medium text-foreground">
            {t('sshServers.bulk.selected', { count: activeSelection.size })}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={bulkBusy}
              onClick={() => {
                setBulkGroupInput('')
                setBulkMode('group')
              }}
            >
              {t('sshServers.bulk.addGroup')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={bulkBusy}
              onClick={() => void handleBulkTier('production')}
            >
              {t('sshServers.bulk.markProd')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={bulkBusy}
              onClick={() => void handleBulkTier('standard')}
            >
              {t('sshServers.bulk.markStandard')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={bulkBusy}
              onClick={() => {
                setBulkCredInput(credentials[0]?.id ?? '')
                setBulkMode('credential')
              }}
            >
              {t('sshServers.bulk.bindCredential')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={bulkBusy}
              onClick={() => void runProbe([...activeSelection])}
            >
              {t('sshServers.bulk.testSelected')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="destructive-outline"
              disabled={bulkBusy}
              onClick={() => void handleDeleteServers([...activeSelection])}
            >
              {t('sshServers.actions.delete')}
            </Button>
          </div>
        </div>
      )}

      {loading && !loaded ? (
        <div
          role="status"
          className="flex items-center justify-center gap-2 rounded-2xl border border-border-subtle bg-subtle py-10 text-hint text-secondary"
        >
          <TurnDots phase="working" className="size-3.5" />
          <span>{t('sshServers.loading')}</span>
        </div>
      ) : servers.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-2xl border border-border-default bg-surface px-6 py-10 text-center">
          <div className="flex size-10 items-center justify-center rounded-xl bg-subtle text-secondary">
            <HugeiconsIcon icon={ServerStack02Icon} size={20} strokeWidth={1.7} />
          </div>
          <div>
            <p className="text-ui font-medium text-foreground">{t('sshServers.empty.title')}</p>
            <p className="mt-1 max-w-md text-hint text-secondary">
              {t('sshServers.empty.description')}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button
              type="button"
              size="dialog"
              onClick={() => {
                setEditingServer(null)
                setImportOpen(true)
              }}
            >
              <HugeiconsIcon icon={Add01Icon} size={14} strokeWidth={2} />
              <span>{t('sshServers.actions.addServers')}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="dialog"
              onClick={() => openSettingsItem('ssh-servers', 'credentials')}
            >
              <HugeiconsIcon icon={Key01Icon} size={14} strokeWidth={1.8} />
              <span>{t('sshServers.actions.manageCredentials')}</span>
            </Button>
          </div>
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-2xl border border-border-default bg-surface p-8 text-center text-hint text-secondary">
          {t('sshServers.filter.noMatches')}
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-border-default bg-surface">
          <div className="flex items-center gap-3 border-b border-border-subtle bg-subtle px-3.5 py-2 text-[11px] font-medium text-tertiary">
            <input
              type="checkbox"
              checked={allVisibleChecked}
              onChange={toggleAllVisible}
              aria-label={t('sshServers.bulk.selectAll')}
              className="size-3.5 rounded border-border-strong accent-(--focus)"
            />
            <span>{t('sshServers.table.server')}</span>
            <span className="ml-auto">{t('sshServers.table.statusAndActions')}</span>
          </div>

          <div className="divide-y divide-border-subtle">
            {filtered.map((server) => {
              const checked = activeSelection.has(server.id)
              const cred = server.credentialId ? credById.get(server.credentialId) : undefined
              const jump = server.jumpServerId ? serverById.get(server.jumpServerId) : undefined
              const hasLease = leasedServerIds.has(server.id)
              const address = `${server.username}@${server.host}:${server.port}`
              const credentialLabel = cred ? cred.name : t('sshServers.table.noCredential')
              return (
                <div
                  key={server.id}
                  className={cn(
                    'flex flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-2.5 transition-colors hover:bg-hover',
                    checked && 'bg-subtle',
                  )}
                >
                  <div className="flex min-w-0 flex-[1_1_12.5rem] items-center gap-3">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleOne(server.id)}
                      aria-label={server.alias}
                      className="size-3.5 shrink-0 rounded border-border-strong accent-(--focus)"
                    />

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          title={server.alias}
                          className="min-w-0 max-w-full truncate font-mono text-ui font-semibold text-foreground"
                        >
                          {server.alias}
                        </span>
                        {server.tier === 'production' && (
                          <span className="shrink-0 rounded bg-(--danger-tint) px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-(--danger)">
                            PROD
                          </span>
                        )}
                        {hasLease && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-(--success-tint) px-1.5 py-0.5 text-[10px] font-medium text-(--success)">
                            <span className="size-1.5 rounded-full bg-(--success)" />
                            {t('sshServers.table.activeLease')}
                          </span>
                        )}
                        {server.groups.map((g) => (
                          <span
                            key={g}
                            title={g}
                            className="max-w-full truncate rounded-md bg-subtle px-1.5 py-0.5 text-[11px] text-secondary"
                          >
                            {g}
                          </span>
                        ))}
                      </div>

                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px] text-secondary">
                        <span title={address} className="min-w-0 max-w-full truncate font-mono">
                          {address}
                        </span>
                        {jump && (
                          <span
                            title={`via ${jump.alias}`}
                            className="min-w-0 max-w-full truncate font-mono text-[11px] text-tertiary"
                          >
                            via {jump.alias}
                          </span>
                        )}
                        {server.note && (
                          <span
                            title={server.note}
                            className="min-w-0 max-w-full truncate text-tertiary"
                          >
                            · {server.note}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-2">
                    <span
                      title={credentialLabel}
                      className={cn(
                        'inline-flex min-w-0 max-w-40 items-center gap-1 rounded-md px-2 py-0.5 text-[11px]',
                        !cred || cred.authType === 'key_file'
                          ? 'bg-(--warning-tint) text-(--warning)'
                          : 'bg-subtle text-secondary',
                      )}
                    >
                      <HugeiconsIcon
                        icon={Key01Icon}
                        size={12}
                        strokeWidth={1.8}
                        className="shrink-0"
                      />
                      <span className="truncate">{credentialLabel}</span>
                    </span>

                    {server.hostKey ? (
                      <span
                        title={`${server.hostKey.algorithm} ${server.hostKey.fingerprint}`}
                        className="inline-flex shrink-0 items-center gap-1 rounded-md bg-(--success-tint) px-2 py-0.5 text-[11px] font-medium text-(--success)"
                      >
                        <HugeiconsIcon
                          icon={CheckmarkCircle02Icon}
                          size={12}
                          strokeWidth={1.9}
                          className="shrink-0"
                        />
                        <span>{t('sshServers.table.verified')}</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void runProbe([server.id])}
                        className="inline-flex shrink-0 items-center gap-1 rounded-md bg-(--warning-tint) px-2 py-0.5 text-[11px] font-medium text-(--warning) hover:opacity-85"
                      >
                        <HugeiconsIcon
                          icon={Alert02Icon}
                          size={12}
                          strokeWidth={1.9}
                          className="shrink-0"
                        />
                        <span>{t('sshServers.table.unverified')}</span>
                      </button>
                    )}

                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        title={t('sshServers.actions.test')}
                        onClick={() => void runProbe([server.id])}
                      >
                        <HugeiconsIcon icon={RefreshIcon} size={13} strokeWidth={1.8} />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        title={t('sshServers.actions.edit')}
                        onClick={() => {
                          setEditingServer(server)
                          setImportOpen(true)
                        }}
                      >
                        <HugeiconsIcon icon={Edit02Icon} size={13} strokeWidth={1.8} />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        title={t('sshServers.actions.delete')}
                        onClick={() => void handleDeleteServers([server.id])}
                      >
                        <HugeiconsIcon icon={Delete02Icon} size={13} strokeWidth={1.8} />
                      </Button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-hint font-medium text-secondary">
            <HugeiconsIcon icon={Clock01Icon} size={14} strokeWidth={1.8} />
            <span>
              {t('sshServers.leases.title')} ({leases.length})
            </span>
          </div>
          {leases.length > 0 && (
            <Button
              type="button"
              size="xs"
              variant="destructive-outline"
              onClick={() => void handleRevokeLease()}
            >
              {t('sshServers.leases.revokeAll')}
            </Button>
          )}
        </div>

        {leases.length === 0 ? (
          <div className="rounded-xl border border-border-subtle bg-subtle px-3.5 py-3 text-hint text-tertiary">
            {t('sshServers.leases.empty')}
          </div>
        ) : (
          <div className="divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-default bg-surface">
            {leases.map((lease) => (
              <div
                key={lease.id}
                className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-hint"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 max-w-full truncate font-medium text-foreground">
                      {lease.agentName}
                    </span>
                    <span
                      className={cn(
                        'shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium',
                        lease.level === 'exec'
                          ? 'bg-(--warning-tint) text-(--warning)'
                          : 'bg-(--success-tint) text-(--success)',
                      )}
                    >
                      {lease.level === 'exec'
                        ? t('sshServers.leases.levelExec')
                        : t('sshServers.leases.levelRead')}
                    </span>
                    <span
                      title={lease.serverAliases.join(', ')}
                      className="min-w-0 max-w-full truncate font-mono text-[11px] text-secondary"
                    >
                      {lease.serverAliases.slice(0, 4).join(', ')}
                      {lease.serverAliases.length > 4 ? ` +${lease.serverAliases.length - 4}` : ''}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[11px] text-tertiary">
                    {t('sshServers.leases.expiresIn', {
                      remaining: formatRemaining(
                        lease.expiresAt,
                        now,
                        t('sshServers.leases.untilSessionEnds'),
                      ),
                    })}
                  </p>
                </div>

                <Button
                  type="button"
                  size="xs"
                  variant="destructive-outline"
                  onClick={() => void handleRevokeLease(lease)}
                >
                  {t('sshServers.leases.revoke')}
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      {forwards.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-hint font-medium text-secondary">
              <HugeiconsIcon
                icon={Link01Icon}
                size={14}
                strokeWidth={1.8}
                className="text-(--switch-on)"
              />
              <span>
                {t('sshServers.forwards.title')} ({forwards.length})
              </span>
            </div>
            <Button
              type="button"
              size="xs"
              variant="destructive-outline"
              onClick={() => void handleStopForward()}
            >
              {t('sshServers.forwards.stopAll')}
            </Button>
          </div>

          <div className="divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-default bg-surface">
            {forwards.map((forward) => (
              <div
                key={forward.id}
                className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-hint"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 max-w-full truncate font-medium text-foreground">
                      {forward.serverAlias}
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-secondary">
                      {formatForwardRemoteTarget(forward)} → {forward.localHost}:{forward.localPort}
                    </span>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => handleOpenForward(forward)}
                  >
                    <HugeiconsIcon
                      icon={canPreviewForward ? Globe02Icon : Copy01Icon}
                      size={12}
                      strokeWidth={1.9}
                    />
                    <span>
                      {canPreviewForward
                        ? t('sshServers.forwards.open')
                        : t('sshServers.forwards.copyUrl')}
                    </span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive-outline"
                    onClick={() => void handleStopForward(forward)}
                  >
                    {t('sshServers.forwards.stop')}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <SshImportDialog
        open={importOpen}
        editing={editingServer}
        servers={servers}
        credentials={credentials}
        onOpenChange={setImportOpen}
        onImported={(ids, shouldProbe) => {
          if (shouldProbe && ids.length > 0) void runProbe(ids)
        }}
      />

      <SshFingerprintDialog
        open={probeOpen}
        probing={probing}
        results={probeResults}
        saving={trustSaving}
        onOpenChange={setProbeOpen}
        onTrust={handleTrustHostKeys}
      />

      <Dialog open={bulkMode !== null} onOpenChange={(next) => !next && setBulkMode(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>
              {bulkMode === 'group'
                ? t('sshServers.bulk.addGroupTitle')
                : t('sshServers.bulk.bindCredentialTitle')}
            </DialogTitle>
          </DialogHeader>
          {bulkMode === 'group' ? (
            <input
              type="text"
              value={bulkGroupInput}
              onChange={(e) => setBulkGroupInput(e.target.value)}
              placeholder="prod-web"
              className="h-9 rounded-lg border border-border-default bg-surface px-3 text-ui text-foreground outline-none focus:border-(--focus)"
            />
          ) : (
            <SshSelect
              value={bulkCredInput}
              options={credentialOptions}
              onValueChange={setBulkCredInput}
              ariaLabel={t('sshServers.fields.credential')}
              disabled={bulkBusy}
              triggerClassName="w-full data-[size=default]:h-9 text-ui text-foreground"
            />
          )}
          <DialogFooter>
            <Button type="button" variant="outline" size="dialog" onClick={() => setBulkMode(null)}>
              {t('sshServers.actions.cancel')}
            </Button>
            <Button
              type="button"
              size="dialog"
              disabled={bulkBusy || (bulkMode === 'group' && !bulkGroupInput.trim())}
              onClick={() => void handleBulkDialogApply()}
            >
              {t('sshServers.actions.apply')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
