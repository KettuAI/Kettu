// The SSH servers page: the master switch, then the servers themselves (no extra click), what
// needs the user under each row, the agents' access grants, open port forwards, and the audit log
// link. The body mounts as one row so the section can sit in Developer tools or on its own page.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Add01Icon,
  Alert02Icon,
  AlertCircleIcon,
  ArrowRight01Icon,
  Clock01Icon,
  Copy01Icon,
  Delete02Icon,
  Edit02Icon,
  File02Icon,
  Globe02Icon,
  Link01Icon,
  RefreshIcon,
  ServerStack02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import {
  buildSshRevokeLeaseParams,
  formatSshDialogError,
  isConfigSshServer,
  serverSignInMode,
  sshLoginUsage,
  sshServerDisplayName,
  type ManagedSshServer,
  type SshAccessLease,
  type SshCredentialMeta,
  type SshPortForward,
  type SshTrustHostKeyEntry,
} from '@shared/ssh-vault'
import { Trans } from '@renderer/components/trans'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { SystemLogo } from '@renderer/components/system-logo'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { copyOrTell } from '@renderer/lib/clipboard'
import { openLinkIn } from '@renderer/features/session/open-link'
import {
  canOpenForwardInBuiltInBrowser,
  formatForwardRemoteTarget,
} from '@renderer/features/session/ssh-forwards-model'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { useSessionsStore } from '@renderer/stores/sessions'
import { refreshSshVault, useHostSshState } from '@renderer/stores/ssh-vault'
import { openSettingsItem } from '@renderer/stores/view'
import { CopyAction, FindField, IconAction, SetButton, SettingSwitch } from '../controls'
import { EmptyCard, Group, GroupNote, ItemLine, ItemRow, RowShell } from '../rows'
import { SshAddDialog, type SshAddedServer } from './ssh-add-dialog'
import { SshDeleteConfirm } from './ssh-delete-confirm'
import { SshEditDialog } from './ssh-edit-dialog'
import {
  compactFingerprint,
  effectiveServerStatus,
  formatCheckedAgo,
  formatLoginRowSummary,
  formatProbeErrorSummary,
  formatServerAddress,
  formatSignInStatusLabel,
  formatUnreachableStatusLabel,
  probeRawErrorText,
  serverOsLogo,
  shortHostKeyAlgo,
  type SshRowDisplayStatus,
} from './ssh-format'
import type { SshConfigDiscovery } from './ssh-import-tab'
import { SshPasswordDialog } from './ssh-password-dialog'
import { SshSyncedKeyNotice } from './ssh-synced-key'
import { clearBeat, setBeatInterval } from '@renderer/lib/beat'
import './ssh-servers.css'

const CHECK_CONCURRENCY = 4
const SEARCH_FROM = 10
const JUST_ADDED_MS = 3000
const UNDO_MS = 5000

function formatLeaseRemaining(
  expiresAt: number | null,
  now: number,
  sessionLabel: string,
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
): string {
  if (expiresAt === null) return sessionLabel
  const diffSec = Math.max(0, Math.floor((expiresAt - now) / 1000))
  const mins = Math.floor(diffSec / 60)
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60)
    const remMins = mins % 60
    return remMins > 0
      ? t('sshServers.leases.leftHoursMins', { hours: hrs, minutes: remMins })
      : t('sshServers.leases.leftHours', { hours: hrs })
  }
  if (mins > 0) return t('sshServers.leases.leftMins', { minutes: mins })
  return t('sshServers.leases.leftSecs', { seconds: diffSec })
}

/** Statuses the attention notice counts: everything that is neither fine nor in progress. */
function needsAttention(status: SshRowDisplayStatus): boolean {
  return (
    status === 'signin_failed' ||
    status === 'new_host_key' ||
    status === 'host_key_changed' ||
    status === 'unreachable'
  )
}

/** The master switch; turning it off closes every open connection. */
export function SshMasterSwitch() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const { snapshot, loading } = useHostSshState(scope.hostId)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void refreshSshVault(scope)
  }, [scope])

  const toggle = async (next: boolean): Promise<void> => {
    setBusy(true)
    try {
      await scope.api.sshVault.setEnabled(next)
      if (!next) toast(t('sshServers.toast.disabledDisconnected'))
    } catch (error) {
      toast(formatSshDialogError(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingSwitch
      label={t('sshServers.enabled.name')}
      checked={snapshot?.enabled ?? false}
      disabled={busy || (loading && !snapshot)}
      onChange={(checked) => void toggle(checked)}
    />
  )
}

/** The page body under the master switch. */
export function SshServersBody() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const { snapshot, leases, forwards, loaded, loading, error } = useHostSshState(scope.hostId)
  const leaseSessionIds = useMemo(
    () => [...new Set(leases.map((lease) => lease.sessionId))],
    [leases],
  )
  const sessionsById = useSessionsStore(
    useShallow((s) => {
      const map: Record<string, SessionSummary | undefined> = {}
      for (const id of leaseSessionIds) {
        const summary = s.byId[id]
        if (summary) map[id] = summary
      }
      return map
    }),
  )

  useEffect(() => {
    void refreshSshVault(scope)
  }, [scope])

  const enabled = snapshot?.enabled ?? false
  const [hidden, setHidden] = useState<Set<string>>(() => new Set())
  const [pendingDeletes, setPendingDeletes] = useState<{ id: string; name: string }[]>([])
  // One map for the component's life; timers are not render state.
  const [deleteTimers] = useState(() => new Map<string, number>())
  useEffect(() => {
    return () => {
      for (const [id, timer] of deleteTimers) {
        window.clearTimeout(timer)
        void scope.api.sshVault.deleteServers([id]).catch((err: unknown) => {
          toast(formatSshDialogError(err))
        })
      }
      deleteTimers.clear()
    }
  }, [scope, deleteTimers])
  const allServers = useMemo(() => snapshot?.servers ?? [], [snapshot])
  const servers = useMemo(() => allServers.filter((s) => !hidden.has(s.id)), [allServers, hidden])
  const credentials = useMemo(() => snapshot?.credentials ?? [], [snapshot])
  const usage = useMemo(() => sshLoginUsage(servers, credentials), [servers, credentials])
  const credById = useMemo(() => new Map(credentials.map((c) => [c.id, c])), [credentials])
  const serverById = useMemo(() => new Map(allServers.map((s) => [s.id, s])), [allServers])

  const [search, setSearch] = useState('')
  const [onlyAttention, setOnlyAttention] = useState(false)
  const [checkingIds, setCheckingIds] = useState<Set<string>>(() => new Set())
  const [checkingAll, setCheckingAll] = useState(false)
  const [dismissedNewKey, setDismissedNewKey] = useState<Set<string>>(() => new Set())
  const [trustBusyId, setTrustBusyId] = useState<string | null>(null)
  const [justAdded, setJustAdded] = useState<Set<string>>(() => new Set())
  const [flashId, setFlashId] = useState<string | null>(null)

  const [addOpen, setAddOpen] = useState(false)
  const [addTab, setAddTab] = useState<'manual' | 'import'>('manual')
  const [editing, setEditing] = useState<ManagedSshServer | null>(null)
  const [passwordFor, setPasswordFor] = useState<ManagedSshServer | null>(null)
  const [discovery, setDiscovery] = useState<SshConfigDiscovery>({ state: 'loading' })

  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setBeatInterval(() => setNow(Date.now()), 30_000)
    return () => clearBeat(timer)
  }, [])

  const loadDiscovery = useCallback(() => {
    void scope.api.sshVault
      .discoverConfig()
      .then((result) =>
        setDiscovery(
          result.state === 'ok'
            ? {
                state: 'ok',
                candidates: result.candidates,
                nonAsciiHosts: result.nonAsciiHosts ?? [],
              }
            : { state: 'failed' },
        ),
      )
      .catch(() => setDiscovery({ state: 'failed' }))
  }, [scope])
  useEffect(() => {
    loadDiscovery()
  }, [loadDiscovery])
  // Already-added marks follow the vault.
  const liveDiscovery: SshConfigDiscovery = useMemo(() => {
    if (discovery.state !== 'ok') return discovery
    const aliases = new Set(servers.map((s) => s.alias.toLowerCase()))
    return {
      ...discovery,
      candidates: discovery.candidates.map((c) => ({
        ...c,
        alreadyAdded: aliases.has(c.alias.toLowerCase()),
      })),
    }
  }, [discovery, servers])
  const importable =
    liveDiscovery.state === 'ok'
      ? liveDiscovery.candidates.filter((c) => !c.alreadyAdded && !c.gitOnly).length
      : 0

  const allGroups = useMemo(() => {
    const set = new Set<string>()
    for (const s of servers) if (s.groups[0]) set.add(s.groups[0])
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [servers])

  const statusById = useMemo(() => {
    const map = new Map<string, SshRowDisplayStatus>()
    for (const s of servers) map.set(s.id, effectiveServerStatus(s, checkingIds))
    return map
  }, [servers, checkingIds])

  const counts = useMemo(() => {
    const c = { ready: 0, signin: 0, newKey: 0, changed: 0, unreachable: 0 }
    for (const s of servers) {
      const st = statusById.get(s.id)
      if (st === 'ready') c.ready++
      else if (st === 'signin_failed') c.signin++
      else if (st === 'new_host_key') c.newKey++
      else if (st === 'host_key_changed') c.changed++
      else if (st === 'unreachable') c.unreachable++
    }
    return { ...c, attention: c.signin + c.newKey + c.changed + c.unreachable }
  }, [servers, statusById])

  const showOnlyAttention = onlyAttention && counts.attention > 0
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return servers.filter((s) => {
      if (showOnlyAttention && !needsAttention(statusById.get(s.id) ?? 'unchecked')) return false
      if (!q || servers.length < SEARCH_FROM) return true
      const hay =
        `${sshServerDisplayName(s)} ${s.alias} ${s.host} ${s.username} ${s.groups.join(' ')}`.toLowerCase()
      return hay.includes(q)
    })
  }, [servers, search, showOnlyAttention, statusById])

  const grouped = useMemo(() => {
    const buckets = new Map<string, ManagedSshServer[]>()
    const other: ManagedSshServer[] = []
    for (const s of filtered) {
      const g = s.groups[0]
      if (g) buckets.set(g, [...(buckets.get(g) ?? []), s])
      else other.push(s)
    }
    const out: { key: string; label?: string; items: ManagedSshServer[] }[] = [
      ...[...buckets.keys()]
        .sort((a, b) => a.localeCompare(b))
        .map((g) => ({ key: g, label: g, items: buckets.get(g)! })),
    ]
    if (other.length > 0)
      out.push({ key: '\u0000other', label: t('sshServers.groups.other'), items: other })
    // One group needs no heading.
    if (
      allGroups.length === 0 ||
      (out.length === 1 && other.length === 0 && allGroups.length <= 1)
    ) {
      for (const g of out) g.label = undefined
    }
    return out
  }, [filtered, allGroups.length, t])

  const runChecks = useCallback(
    async (ids: string[]) => {
      const unique = [...new Set(ids)]
      if (unique.length === 0) return
      setDismissedNewKey((prev) => {
        if (prev.size === 0) return prev
        const next = new Set(prev)
        for (const id of unique) next.delete(id)
        return next
      })
      setCheckingIds((prev) => new Set([...prev, ...unique]))
      const queue = [...unique]
      const worker = async (): Promise<void> => {
        while (queue.length > 0) {
          const id = queue.shift()!
          try {
            // Checking one server is something the user waits for; a whole list never asks them.
            await scope.request('ssh.probeServers', {
              serverIds: [id],
              ...(unique.length === 1 && !isWeb ? { signIn: true } : {}),
            })
          } catch (err) {
            if (unique.length === 1) toast(formatSshDialogError(err))
          } finally {
            setCheckingIds((prev) => {
              const next = new Set(prev)
              next.delete(id)
              return next
            })
          }
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(CHECK_CONCURRENCY, queue.length) }, () => worker()),
      )
      void refreshSshVault(scope)
    },
    [scope],
  )

  const checkAll = async (): Promise<void> => {
    setCheckingAll(true)
    try {
      await runChecks(servers.map((s) => s.id))
    } finally {
      setCheckingAll(false)
    }
  }

  const highlight = useCallback((ids: string[], tag: boolean) => {
    if (tag) {
      setJustAdded(new Set(ids))
      window.setTimeout(() => setJustAdded(new Set()), JUST_ADDED_MS)
    }
    const first = ids[0]
    if (!first) return
    setFlashId(first)
    window.setTimeout(() => setFlashId((cur) => (cur === first ? null : cur)), JUST_ADDED_MS)
    window.setTimeout(() => {
      document
        .querySelector(`[data-ssh-server="${CSS.escape(first)}"]`)
        ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }, 50)
  }, [])

  const handleAdded = (added: SshAddedServer[]): void => {
    if (added.length === 0) return
    highlight(
      added.map((a) => a.id),
      true,
    )
    const one = added.length === 1 ? added[0]! : null
    toast(
      one
        ? one.unreachable
          ? t('sshServers.toast.addedUnreachable', { name: one.name })
          : t('sshServers.toast.added', { name: one.name })
        : t('sshServers.toast.addedMany', { count: added.length }),
    )
    void runChecks(added.map((a) => a.id))
  }

  const handleTrust = async (server: ManagedSshServer, entry: SshTrustHostKeyEntry) => {
    setTrustBusyId(server.id)
    try {
      await scope.api.sshVault.trustHostKeys([entry])
      await runChecks([server.id])
    } catch (err) {
      toast(formatSshDialogError(err))
    } finally {
      setTrustBusyId(null)
    }
  }

  const unhide = (id: string): void => {
    setHidden((prev) => {
      const next = new Set(prev)
      next.delete(id)
      return next
    })
  }

  const deleteNow = (id: string): void => {
    void scope.api.sshVault.deleteServers([id]).catch((err: unknown) => {
      toast(formatSshDialogError(err))
      unhide(id)
    })
  }

  // Toasts sit under the Settings dialog, so the undo stays in the list: the server is hidden at
  // once and deleted when the strip times out, or right away when the page closes.
  const handleDelete = (server: ManagedSshServer): void => {
    const id = server.id
    setHidden((prev) => new Set(prev).add(id))
    setPendingDeletes((prev) => [
      ...prev.filter((p) => p.id !== id),
      { id, name: sshServerDisplayName(server) },
    ])
    const timers = deleteTimers
    window.clearTimeout(timers.get(id))
    timers.set(
      id,
      window.setTimeout(() => {
        timers.delete(id)
        setPendingDeletes((prev) => prev.filter((p) => p.id !== id))
        deleteNow(id)
      }, UNDO_MS),
    )
  }

  const undoDelete = (id: string): void => {
    window.clearTimeout(deleteTimers.get(id))
    deleteTimers.delete(id)
    setPendingDeletes((prev) => prev.filter((p) => p.id !== id))
    unhide(id)
  }

  const handleDeleteSavedLogin = (id: string): void => {
    void scope.api.sshVault.deleteCredential(id).catch((err: unknown) => {
      toast(formatSshDialogError(err))
    })
  }

  const handleRevokeLease = async (lease?: SshAccessLease): Promise<void> => {
    try {
      await scope.request('ssh.revokeLease', buildSshRevokeLeaseParams(lease))
      toast(lease ? t('sshServers.toast.leaseRevoked') : t('sshServers.toast.allLeasesRevoked'))
    } catch (err) {
      toast(formatSshDialogError(err))
    }
  }

  const canPreviewForward = canOpenForwardInBuiltInBrowser(scope.hostId, isWeb)
  const handleOpenForward = (forward: SshPortForward): void => {
    if (canPreviewForward) {
      openLinkIn(forward.previewUrl, 'session', forward.sessionId)
      return
    }
    void copyOrTell(forward.previewUrl, () =>
      toast(t('sshServers.toast.forwardCopied', { url: forward.previewUrl })),
    )
  }
  const handleStopForward = async (forward?: SshPortForward): Promise<void> => {
    try {
      await scope.request('ssh.stopForward', forward ? { id: forward.id } : { all: true })
      toast(
        forward ? t('sshServers.toast.forwardStopped') : t('sshServers.toast.allForwardsStopped'),
      )
    } catch (err) {
      toast(formatSshDialogError(err))
    }
  }

  const summary = (() => {
    if (servers.length === 0) return null
    if (counts.ready === servers.length)
      return t('sshServers.list.allReady', { count: servers.length })
    const parts: string[] = []
    if (counts.ready > 0) parts.push(t('sshServers.list.readyPart', { count: counts.ready }))
    if (counts.attention > 0)
      parts.push(t('sshServers.list.attentionPart', { count: counts.attention }))
    const rest = servers.length - counts.ready - counts.attention
    if (rest > 0 && parts.length === 0) return t('sshServers.list.notChecked', { count: rest })
    return t('sshServers.list.summary', { parts: parts.join(t('sshServers.list.sep')) })
  })()

  const attentionDetail = [
    counts.signin > 0 ? t('sshServers.attention.signin', { count: counts.signin }) : null,
    counts.newKey > 0 ? t('sshServers.attention.newKey', { count: counts.newKey }) : null,
    counts.unreachable > 0
      ? t('sshServers.attention.unreachable', { count: counts.unreachable })
      : null,
    counts.changed > 0 ? t('sshServers.attention.changed', { count: counts.changed }) : null,
  ]
    .filter(Boolean)
    .join(t('sshServers.list.sep'))

  const configServers = servers.filter(isConfigSshServer)
  const openAdd = (tab: 'manual' | 'import'): void => {
    setAddTab(tab)
    setAddOpen(true)
  }

  const headActions = (
    <>
      <SetButton
        type="button"
        variant="secondary"
        size="md"
        disabled={checkingAll || servers.length === 0}
        icon={checkingAll ? <Spinner /> : <Icon icon={RefreshIcon} size={14} />}
        onClick={() => void checkAll()}
      >
        {checkingAll ? t('sshServers.list.checkingAll') : t('sshServers.list.checkAll')}
      </SetButton>
      <SetButton
        type="button"
        variant="primary"
        size="md"
        icon={<Icon icon={Add01Icon} size={14} />}
        data-ssh-add-trigger=""
        onClick={() => openAdd('manual')}
      >
        {t('sshServers.list.add')}
      </SetButton>
    </>
  )

  const undoStrip =
    pendingDeletes.length > 0 ? (
      <div className="ss-undo-list">
        {pendingDeletes.map((p) => (
          <div key={p.id} role="status" className="ss-undo">
            <Icon icon={Delete02Icon} size={15} />
            <span>{t('sshServers.toast.deleted', { name: p.name })}</span>
            <SetButton type="button" variant="secondary" size="sm" onClick={() => undoDelete(p.id)}>
              {t('sshServers.toast.undo')}
            </SetButton>
          </div>
        ))}
      </div>
    ) : null

  return (
    <div className="k-groups ss-body">
      {error && (
        <div className="k-alert" data-tone="red">
          <Icon icon={AlertCircleIcon} size={18} />
          <span className="k-alert__body">
            <b>{error}</b>
          </span>
        </div>
      )}

      {loading && !loaded ? (
        <div role="status" className="ss-loading">
          <TurnDots phase="working" className="size-3.5" />
          <span>{t('sshServers.loading')}</span>
        </div>
      ) : servers.length === 0 ? (
        <>
          {undoStrip}
          <EmptyCard
            title={t('sshServers.list.emptyTitle')}
            hint={t('sshServers.list.emptyHint')}
            action={
              <span className="ss-acts">
                <SetButton
                  type="button"
                  variant="primary"
                  size="md"
                  icon={<Icon icon={Add01Icon} size={14} />}
                  data-ssh-add-trigger=""
                  onClick={() => openAdd('manual')}
                >
                  {t('sshServers.list.add')}
                </SetButton>
                {importable > 0 && (
                  <SetButton
                    type="button"
                    variant="secondary"
                    size="md"
                    onClick={() => openAdd('import')}
                  >
                    {t('sshServers.addDialog.tabImport', { count: importable })}
                  </SetButton>
                )}
              </span>
            }
          />
        </>
      ) : (
        <section className="k-group" aria-label={t('sshServers.list.title')}>
          <header className="ui-sg-head ui-ss-head">
            <span>
              <h2>
                {t('sshServers.list.title')}
                <span className="k-num">· {servers.length}</span>
              </h2>
              {summary && <p>{summary}</p>}
            </span>
            <span className="k-head-actions">{headActions}</span>
          </header>

          {undoStrip}

          {counts.attention > 0 && (
            <div className="k-alert ss-attention" data-tone="amber">
              <Icon icon={Alert02Icon} size={18} />
              <span className="k-alert__body">
                <b>{t('sshServers.attention.title', { count: counts.attention })}</b>
                <small>{t('sshServers.attention.detail', { list: attentionDetail })}</small>
              </span>
              <span className="ss-acts">
                <SetButton
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setOnlyAttention((v) => !v)}
                >
                  {showOnlyAttention
                    ? t('sshServers.attention.showAll')
                    : t('sshServers.attention.showOnly')}
                </SetButton>
              </span>
            </div>
          )}

          {servers.length >= SEARCH_FROM && (
            <FindField
              value={search}
              onChange={setSearch}
              label={t('sshServers.list.search')}
              clearLabel={t('sshServers.list.clearSearch')}
              className="ss-find"
              deferComposing
            />
          )}

          {grouped.length === 0 ? (
            <EmptyCard title={t('sshServers.list.noMatches')} />
          ) : (
            grouped.map((grp) => (
              <div key={grp.key} className="ss-server-group">
                {grp.label && (
                  <p className="ss-group-label">
                    {grp.label} · {grp.items.length}
                  </p>
                )}
                <div className="ui-sg-card">
                  {grp.items.map((server) => {
                    const cred = server.credentialId ? credById.get(server.credentialId) : undefined
                    const sharedWith =
                      cred && serverSignInMode(server) !== 'ssh_config'
                        ? (usage.get(cred.id) ?? []).filter((s) => s.id !== server.id)
                        : []
                    return (
                      <ServerRow
                        key={server.id}
                        server={server}
                        status={statusById.get(server.id) ?? 'unchecked'}
                        cred={cred}
                        sharedWith={sharedWith}
                        jumpName={
                          server.jumpServerId
                            ? (() => {
                                const j = serverById.get(server.jumpServerId)
                                return j ? sshServerDisplayName(j) : undefined
                              })()
                            : server.proxyJump
                        }
                        now={now}
                        justAdded={justAdded.has(server.id)}
                        flash={flashId === server.id}
                        dismissedNewKey={dismissedNewKey.has(server.id)}
                        trustBusy={trustBusyId === server.id}
                        deleteButton={
                          <SshDeleteConfirm
                            server={server}
                            credentials={credentials}
                            usage={usage}
                            onConfirm={() => handleDelete(server)}
                          />
                        }
                        onCheck={() => void runChecks([server.id])}
                        onEdit={() => setEditing(server)}
                        onChangePassword={() => setPasswordFor(server)}
                        onTrust={(entry) => void handleTrust(server, entry)}
                        onDismissNewKey={() =>
                          setDismissedNewKey((prev) => new Set(prev).add(server.id))
                        }
                      />
                    )
                  })}
                </div>
              </div>
            ))
          )}

          {configServers.length > 0 && (
            <GroupNote>
              <Trans
                i18nKey="sshServers.list.configNote"
                ns="settings"
                values={{
                  names: configServers.slice(0, 3).map(sshServerDisplayName).join('、'),
                }}
                components={{ code: <code className="ss-code" /> }}
              />
            </GroupNote>
          )}
        </section>
      )}

      {enabled && leases.length > 0 && (
        <Group
          label={t('sshServers.leases.groupTitle')}
          count={leases.length}
          actions={
            <SetButton
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void handleRevokeLease()}
            >
              {t('sshServers.leases.revokeAll')}
            </SetButton>
          }
        >
          {leases.map((lease) => {
            const session = sessionsById[lease.sessionId]
            const title = session?.title || lease.agentName
            const names = lease.serverIds.map((id, i) => {
              const s = serverById.get(id)
              return s ? sshServerDisplayName(s) : (lease.serverAliases[i] ?? id)
            })
            const serversText =
              names.slice(0, 4).join('、') + (names.length > 4 ? ` +${names.length - 4}` : '')
            const detail = [
              session?.title ? lease.agentName : null,
              serversText,
              lease.level === 'exec'
                ? t('sshServers.leases.runCommands')
                : t('sshServers.leases.readOnly'),
              formatLeaseRemaining(lease.expiresAt, now, t('sshServers.leases.thisSession'), t),
            ].filter(Boolean)
            return (
              <RowShell key={lease.id}>
                <div className="ui-sg-row">
                  <span className="k-thing">
                    <span className="k-mark" aria-hidden>
                      {session?.agentId ? (
                        <AgentMark agent={session.agentId} size={20} hostId={scope.hostId} />
                      ) : (
                        <Icon icon={Clock01Icon} size={20} />
                      )}
                    </span>
                    <span className="ui-sg-label k-lines">
                      <b className="k-row-title">{title}</b>
                      <small>{detail.join(' · ')}</small>
                    </span>
                  </span>
                  <span className="ui-sg-control">
                    <SetButton
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => void handleRevokeLease(lease)}
                    >
                      {t('sshServers.leases.revoke')}
                    </SetButton>
                  </span>
                </div>
              </RowShell>
            )
          })}
        </Group>
      )}

      {forwards.length > 0 && (
        <Group
          label={t('sshServers.forwards.title')}
          count={forwards.length}
          actions={
            <SetButton
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void handleStopForward()}
            >
              {t('sshServers.forwards.stopAll')}
            </SetButton>
          }
        >
          {forwards.map((forward) => {
            const s = serverById.get(forward.serverId)
            return (
              <RowShell key={forward.id}>
                <div className="ui-sg-row">
                  <span className="k-thing">
                    <span className="k-mark ss-os" aria-hidden>
                      <Icon icon={Link01Icon} size={18} />
                    </span>
                    <span className="ui-sg-label k-lines">
                      <b className="k-row-title">
                        {s ? sshServerDisplayName(s) : forward.serverAlias}
                      </b>
                      <small className="ss-addr">
                        {formatForwardRemoteTarget(forward)} → {forward.localHost}:
                        {forward.localPort}
                      </small>
                    </span>
                  </span>
                  <span className="ui-sg-control">
                    <span className="ss-acts">
                      <SetButton
                        type="button"
                        variant="secondary"
                        size="sm"
                        icon={
                          <Icon icon={canPreviewForward ? Globe02Icon : Copy01Icon} size={13} />
                        }
                        onClick={() => handleOpenForward(forward)}
                      >
                        {canPreviewForward
                          ? t('sshServers.forwards.open')
                          : t('sshServers.forwards.copyUrl')}
                      </SetButton>
                      <SetButton
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => void handleStopForward(forward)}
                      >
                        {t('sshServers.forwards.stop')}
                      </SetButton>
                    </span>
                  </span>
                </div>
              </RowShell>
            )
          })}
        </Group>
      )}

      <Group label={t('sshServers.list.records')}>
        <AuditLinkRow />
      </Group>

      <SshAddDialog
        key={addTab}
        open={addOpen}
        initialTab={addTab}
        onOpenChange={setAddOpen}
        servers={servers}
        credentials={credentials}
        usage={usage}
        allGroups={allGroups}
        discovery={liveDiscovery}
        onAdded={handleAdded}
        onShowServer={(id) => highlight([id], false)}
        onImported={(ids) => {
          if (ids.length > 0) {
            highlight(ids, false)
            void runChecks(ids)
          }
          loadDiscovery()
        }}
        onDeleteSavedLogin={handleDeleteSavedLogin}
      />
      <SshEditDialog
        server={editing}
        onOpenChange={(open) => {
          if (!open) setEditing(null)
        }}
        servers={servers}
        credentials={credentials}
        usage={usage}
        allGroups={allGroups}
        onSaved={(ids) => void runChecks(ids)}
        onDelete={handleDelete}
        onDeleteSavedLogin={handleDeleteSavedLogin}
      />
      <SshPasswordDialog
        server={passwordFor}
        onOpenChange={(open) => {
          if (!open) setPasswordFor(null)
        }}
        credentials={credentials}
        usage={usage}
        onSaved={(ids) => void runChecks(ids)}
      />
    </div>
  )
}

/** Records › Audit log, with today's count. */
function AuditLinkRow() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const [todayCount, setTodayCount] = useState(0)

  useEffect(() => {
    let cancelled = false
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    void scope.api.sshVault
      .queryAudit({ limit: 200 })
      .then((records) => {
        if (!cancelled) setTodayCount(records.filter((r) => r.timestamp >= start.getTime()).length)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [scope])

  return (
    <ItemRow
      item="audit"
      label={t('sshServers.audit.name')}
      tile={<Icon icon={File02Icon} size={20} />}
      name={t('sshServers.audit.name')}
      right={
        todayCount > 0 ? (
          <span className="ss-end-note">
            {t('sshServers.list.auditToday', { count: todayCount })}
          </span>
        ) : null
      }
      onOpen={() => openSettingsItem('ssh-servers', 'audit')}
    >
      <ItemLine>{t('sshServers.list.auditDesc')}</ItemLine>
    </ItemRow>
  )
}

function ServerRow({
  server,
  status,
  cred,
  sharedWith,
  jumpName,
  now,
  justAdded,
  flash,
  dismissedNewKey,
  trustBusy,
  deleteButton,
  onCheck,
  onEdit,
  onChangePassword,
  onTrust,
  onDismissNewKey,
}: {
  server: ManagedSshServer
  status: SshRowDisplayStatus
  cred: SshCredentialMeta | undefined
  sharedWith: ManagedSshServer[]
  jumpName: string | undefined
  now: number
  justAdded: boolean
  flash: boolean
  dismissedNewKey: boolean
  trustBusy: boolean
  deleteButton: React.ReactNode
  onCheck: () => void
  onEdit: () => void
  onChangePassword: () => void
  onTrust: (entry: SshTrustHostKeyEntry) => void
  onDismissNewKey: () => void
}) {
  const { t } = useTranslation('settings')
  const { t: tSsh } = useTranslation('ssh')
  const configSignIn = serverSignInMode(server) === 'ssh_config'
  const loginSummary = configSignIn
    ? null
    : formatLoginRowSummary(cred, sharedWith, t, server.syncCredentialIssue)
  const osLogo = serverOsLogo(server.remoteOs)
  const offered = server.lastCheck?.offeredKey
  const expected = server.lastCheck?.expectedKey
  const rawError = probeRawErrorText(server)
  const checkStamp = server.lastCheck?.checkedAt ?? 0
  const [rawOpenStamp, setRawOpenStamp] = useState<number | null>(null)
  const rawOpen = rawOpenStamp !== null && rawOpenStamp === checkStamp
  const rowRef = useRef<HTMLDivElement>(null)

  const rawToggle = rawError ? (
    <button
      type="button"
      className="ss-raw-toggle"
      aria-expanded={rawOpen}
      onClick={() => setRawOpenStamp((prev) => (prev === checkStamp ? null : checkStamp))}
    >
      <Icon icon={ArrowRight01Icon} size={13} />
      <span>{tSsh('probeError.rawToggle')}</span>
    </button>
  ) : null
  const rawPanel =
    rawError && rawOpen ? (
      <div className="ss-raw-error">
        <pre data-selectable="">{rawError}</pre>
        <CopyAction text={rawError} label={tSsh('probeError.copyRawError')} />
      </div>
    ) : null

  const checkAgain = (
    <SetButton type="button" variant="ghost" size="sm" onClick={onCheck}>
      {t('sshServers.fix.checkAgain')}
    </SetButton>
  )

  const copyBoth = (): void => {
    const lines = [
      expected ? `${t('sshServers.fingerprint.expected')}: ${expected.fingerprint}` : null,
      offered ? `${t('sshServers.fingerprint.received')}: ${offered.fingerprint}` : null,
    ].filter(Boolean)
    void copyOrTell(lines.join('\n'), () => toast(t('sshServers.toast.copiedBoth')))
  }

  const trustEntry = offered
    ? {
        serverId: server.id,
        algorithm: offered.algorithm,
        fingerprint: offered.fingerprint,
        publicKeyBase64: offered.publicKeyBase64,
        hostPattern: offered.hostPattern,
      }
    : null

  return (
    <div
      ref={rowRef}
      className="k-row ss-server"
      data-ssh-server={server.id}
      data-dim={status === 'git_only' ? '' : undefined}
      data-just={justAdded || undefined}
      data-flash={flash || undefined}
    >
      <div className="ui-sg-row">
        <span className="k-thing">
          <span className="k-mark ss-os" aria-hidden>
            {osLogo ? (
              <SystemLogo name={osLogo} className="size-5" />
            ) : (
              <Icon icon={ServerStack02Icon} size={20} />
            )}
          </span>
          <span className="ui-sg-label k-lines">
            <b className="k-row-title">
              <span className="k-host-title">
                <span className="k-name">{sshServerDisplayName(server)}</span>
                {server.tier === 'production' && (
                  <span className="ss-prod">{t('sshServers.badges.production')}</span>
                )}
                {justAdded && <span className="ss-just">{t('sshServers.list.justAdded')}</span>}
              </span>
            </b>
            <small>
              <span className="ss-addr">{formatServerAddress(server)}</span>
              {jumpName ? ` · ${t('sshServers.row.via', { jump: jumpName })}` : ''}
              {loginSummary ? ` · ${loginSummary}` : ''}
            </small>
          </span>
        </span>
        <span className="k-end">
          <StatusMark server={server} status={status} now={now} />
          <span className="ss-tools">
            <IconAction
              label={t('sshServers.actions.check')}
              icon={RefreshIcon}
              disabled={status === 'checking'}
              onClick={onCheck}
            />
            <IconAction label={t('sshServers.actions.edit')} icon={Edit02Icon} onClick={onEdit} />
            {deleteButton}
          </span>
        </span>
      </div>

      {status === 'signin_failed' && (
        <div className="ss-fix">
          <p>{formatProbeErrorSummary(server, t, tSsh)}</p>
          <span className="ss-acts">
            {configSignIn || Boolean(server.syncCredentialIssue) ? (
              <SetButton type="button" variant="secondary" size="sm" onClick={onEdit}>
                {t('sshServers.fix.changeSignIn')}
              </SetButton>
            ) : (
              <SetButton type="button" variant="secondary" size="sm" onClick={onChangePassword}>
                {t('sshServers.fix.changePassword')}
              </SetButton>
            )}
            {checkAgain}
            {rawToggle}
          </span>
          {rawPanel}
        </div>
      )}

      {status === 'new_host_key' && !dismissedNewKey && offered && trustEntry && (
        <div className="ss-fix">
          <p>
            <Trans
              i18nKey="sshServers.fix.newKeyDesc"
              ns="settings"
              values={{ alias: sshServerDisplayName(server) }}
              components={{ code: <code className="ss-code" /> }}
            />
          </p>
          <div className="ss-fp">
            <span className="ss-fp__algo">{shortHostKeyAlgo(offered.algorithm)}</span>
            <code data-selectable="" title={offered.fingerprint}>
              {offered.fingerprint}
            </code>
            <CopyAction text={offered.fingerprint} label={t('sshServers.actions.copy')} />
          </div>
          <span className="ss-acts">
            <SetButton
              type="button"
              variant="secondary"
              size="sm"
              loading={trustBusy}
              onClick={() => onTrust(trustEntry)}
            >
              {t('sshServers.fix.trust')}
            </SetButton>
            <SetButton
              type="button"
              variant="ghost"
              size="sm"
              disabled={trustBusy}
              onClick={onDismissNewKey}
            >
              {t('sshServers.fix.notNow')}
            </SetButton>
          </span>
        </div>
      )}

      {((status === 'new_host_key' && !offered) || (status === 'host_key_changed' && !offered)) && (
        <div className="ss-fix">
          <p>{formatProbeErrorSummary(server, t, tSsh)}</p>
          <span className="ss-acts">
            {checkAgain}
            {rawToggle}
          </span>
          {rawPanel}
        </div>
      )}

      {status === 'host_key_changed' && offered && trustEntry && (
        <div className="ss-fix">
          <div className="k-alert ss-alert-stack" data-tone="red">
            <Icon icon={AlertCircleIcon} size={18} />
            <span className="k-alert__body">
              <b>{t('sshServers.fix.changedTitle')}</b>
              <small>
                <Trans
                  i18nKey="sshServers.fix.changedBody"
                  ns="settings"
                  values={{
                    expected: expected ? compactFingerprint(expected.fingerprint) : '?',
                    received: compactFingerprint(offered.fingerprint),
                  }}
                  components={{
                    code1: <code className="ss-code" />,
                    code2: <code className="ss-code" />,
                  }}
                />
              </small>
              <span className="ss-acts">
                <SetButton
                  type="button"
                  variant="secondary"
                  size="sm"
                  loading={trustBusy}
                  onClick={() => onTrust({ ...trustEntry, replace: true })}
                >
                  {t('sshServers.fix.trustNewKey')}
                </SetButton>
                <SetButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={trustBusy}
                  onClick={copyBoth}
                >
                  {t('sshServers.fix.copyBoth')}
                </SetButton>
              </span>
            </span>
          </div>
        </div>
      )}

      {status === 'unreachable' && (
        <div className="ss-fix">
          <p>{formatProbeErrorSummary(server, t, tSsh)}</p>
          <span className="ss-acts">
            {checkAgain}
            {rawToggle}
          </span>
          {rawPanel}
        </div>
      )}

      <SshSyncedKeyNotice server={server} />
    </div>
  )
}

/** A server's connection state as the SSH servers list shows it. */
export function StatusMark({
  server,
  status,
  now,
}: {
  server: ManagedSshServer
  status: SshRowDisplayStatus
  now: number
}) {
  const { t } = useTranslation('settings')
  const { t: tSsh } = useTranslation('ssh')

  if (status === 'ready') {
    const ago = formatCheckedAgo(server.lastCheck?.checkedAt, now, t)
    const label = ago
      ? t('sshServers.status.readyChecked', { when: ago })
      : t('sshServers.status.ready')
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="ss-status" data-kind="ready" aria-label={label} tabIndex={0}>
              <i />
            </span>
          }
        />
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    )
  }
  if (status === 'checking') {
    return (
      <span className="ss-status" data-kind="checking">
        <Spinner className="size-3" />
        {t('sshServers.status.checking')}
      </span>
    )
  }
  const kind = {
    signin_failed: 'signin',
    new_host_key: 'newkey',
    host_key_changed: 'changed',
    unreachable: 'down',
    git_only: 'git',
    unchecked: 'unchecked',
  }[status]
  const text =
    status === 'signin_failed'
      ? formatSignInStatusLabel(server, t, tSsh)
      : status === 'unreachable'
        ? formatUnreachableStatusLabel(server, t, tSsh)
        : status === 'new_host_key'
          ? t('sshServers.status.newHostKey')
          : status === 'host_key_changed'
            ? t('sshServers.status.hostKeyChanged')
            : status === 'git_only'
              ? t('sshServers.status.gitOnly')
              : t('sshServers.status.unchecked')
  return (
    <span className="ss-status" data-kind={kind}>
      <i />
      {text}
    </span>
  )
}
