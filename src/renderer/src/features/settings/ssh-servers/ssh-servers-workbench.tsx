// Settings › Developer tools › SSH servers components:
//   - Master switch and three overview rows (Servers, Credentials, Audit log)
//   - Servers sub-page with grouped server cards, live batch checks, inline host-key & sign-in fixes,
//     "Sign in with..." dropdown, Agent access leases, and active port forwards.

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Add01Icon,
  Alert02Icon,
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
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
  SquareLockPasswordIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import { Trans } from '@renderer/components/trans'
import {
  buildSshRevokeLeaseParams,
  isConfigSshServer,
  serverSignInMode,
  type ManagedSshServer,
  type SshAccessLease,
  type SshCredentialMeta,
  type SshPortForward,
  type SshTrustHostKeyEntry,
} from '@shared/ssh-vault'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { SystemLogo } from '@renderer/components/system-logo'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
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
import { openSettingsItem, settingsBack } from '@renderer/stores/view'
import { CopyAction, IconAction, SetButton, SettingSwitch } from '../controls'
import { EmptyCard, Group, GroupNote, ItemLine, ItemRow, PageHeader, RowShell } from '../rows'
import {
  SshCredentialQuickDialog,
  type SshQuickCredentialKind,
} from './ssh-credential-quick-dialog'
import { SshEditDialog } from './ssh-edit-dialog'
import {
  compactFingerprint,
  effectiveServerStatus,
  formatCredentialRowSummary,
  formatCredentialType,
  formatProbeErrorSummary,
  formatServerAddress,
  formatSignInFailureReason,
  formatSignInStatusLabel,
  formatUnreachableStatusLabel,
  isNeedsYouStatus,
  probeRawErrorText,
  serverOsLogo,
  shortHostKeyAlgo,
  type SshRowDisplayStatus,
} from './ssh-format'
import { SshImportDialog } from './ssh-import-dialog'
import './ssh-servers.css'

const CHECK_CONCURRENCY = 4
const OTHER_GROUP_SENTINEL = '__other__'
let nextBatchRunId = 0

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

/** Master switch row control in Settings › Developer tools › SSH servers. */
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
    <SettingSwitch
      label={t('sshServers.enabled.name')}
      checked={enabled}
      disabled={busy || (loading && !snapshot)}
      onChange={(checked) => void toggle(checked)}
    />
  )
}

/** Developer tools › SSH servers › Servers overview row. */
export function SshDevtoolsServersRow() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const { snapshot } = useHostSshState(scope.hostId)
  const { totalCount, readyCount } = useMemo(() => {
    const servers = snapshot?.servers ?? []
    const empty = new Set<string>()
    return {
      totalCount: servers.length,
      readyCount: servers.filter((s) => effectiveServerStatus(s, empty) === 'ready').length,
    }
  }, [snapshot?.servers])

  const right =
    totalCount === 0 ? null : readyCount > 0 ? (
      <span className="ss-end-note">
        <span className="k-dot" data-tone="ok" aria-hidden />
        {t('sshServers.devtools.readyCount', { count: readyCount })}
      </span>
    ) : (
      <span className="ss-end-note">
        {t('sshServers.devtools.serverCount', { count: totalCount })}
      </span>
    )

  return (
    <ItemRow
      item="servers"
      label={t('sshServers.devtools.serversName')}
      tile={<Icon icon={ServerStack02Icon} size={20} />}
      name={t('sshServers.devtools.serversName')}
      right={right}
      onOpen={() => openSettingsItem('ssh-servers', 'servers')}
    >
      <ItemLine>
        <Trans
          i18nKey="sshServers.devtools.serversDesc"
          ns="settings"
          components={{ code: <code className="ss-code" /> }}
        />
      </ItemLine>
    </ItemRow>
  )
}

/** Developer tools › SSH servers › Credentials overview row. */
export function SshDevtoolsCredentialsRow() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const { snapshot } = useHostSshState(scope.hostId)
  const count = snapshot?.credentials.length ?? 0

  return (
    <ItemRow
      item="credentials"
      label={t('sshServers.devtools.credentialsName')}
      tile={<Icon icon={Key01Icon} size={20} />}
      name={t('sshServers.devtools.credentialsName')}
      right={count > 0 ? <span className="ss-end-note">{count}</span> : null}
      onOpen={() => openSettingsItem('ssh-servers', 'credentials')}
    >
      <ItemLine>{t('sshServers.devtools.credentialsDesc')}</ItemLine>
    </ItemRow>
  )
}

/** Developer tools › SSH servers › Audit log overview row. */
export function SshDevtoolsAuditRow() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const [todayCount, setTodayCount] = useState(0)

  useEffect(() => {
    let cancelled = false
    const startOfToday = new Date()
    startOfToday.setHours(0, 0, 0, 0)
    const cutoff = startOfToday.getTime()
    void scope.api.sshVault
      .queryAudit({ limit: 200 })
      .then((records) => {
        if (cancelled) return
        setTodayCount(records.filter((r) => r.timestamp >= cutoff).length)
      })
      .catch(() => {
        // Ignore audit count failure on overview row.
      })
    return () => {
      cancelled = true
    }
  }, [scope])

  return (
    <ItemRow
      item="audit"
      label={t('sshServers.devtools.auditName')}
      tile={<Icon icon={File02Icon} size={20} />}
      name={t('sshServers.devtools.auditName')}
      right={
        todayCount > 0 ? (
          <span className="ss-end-note">
            {t('sshServers.devtools.auditToday', { count: todayCount })}
          </span>
        ) : null
      }
      onOpen={() => openSettingsItem('ssh-servers', 'audit')}
    >
      <ItemLine>{t('sshServers.devtools.auditDesc')}</ItemLine>
    </ItemRow>
  )
}

interface BatchCheckState {
  runId: number
  total: number
  done: number
  ready: number
}

/** Settings › Developer tools › SSH servers › Servers page. */
export function SshServersPage() {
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

  const servers = useMemo(() => snapshot?.servers ?? [], [snapshot])
  const credentials = useMemo(() => snapshot?.credentials ?? [], [snapshot])
  const plainTextSecrets = snapshot?.plainTextSecrets ?? false
  const credById = useMemo(() => new Map(credentials.map((c) => [c.id, c])), [credentials])
  const serverById = useMemo(() => new Map(servers.map((s) => [s.id, s])), [servers])

  const [search, setSearch] = useState('')
  const [groupFilter, setGroupFilter] = useState<string>('all')
  const [onlyNeedsYou, setOnlyNeedsYou] = useState(false)

  // Live check state
  const [checkingIds, setCheckingIds] = useState<Set<string>>(() => new Set())
  const [batchCheck, setBatchCheck] = useState<BatchCheckState | null>(null)
  const [dismissedNewKeyIds, setDismissedNewKeyIds] = useState<Set<string>>(() => new Set())
  const [trustBusyId, setTrustBusyId] = useState<string | null>(null)

  // Dialogs
  const [addOpen, setAddOpen] = useState(false)
  const [editingServer, setEditingServer] = useState<ManagedSshServer | null>(null)
  const [quickCred, setQuickCred] = useState<{
    server: ManagedSshServer
    kind: SshQuickCredentialKind
  } | null>(null)

  // Live lease countdown ticker
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (leases.length === 0) return
    const timer = window.setInterval(() => setNow(Date.now()), 15_000)
    return () => window.clearInterval(timer)
  }, [leases.length])

  const allGroups = useMemo(() => {
    const set = new Set<string>()
    for (const s of servers) {
      if (s.groups[0]) set.add(s.groups[0])
    }
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [servers])

  const hasUngrouped = useMemo(() => servers.some((s) => s.groups.length === 0), [servers])

  const statusById = useMemo(() => {
    const map = new Map<string, SshRowDisplayStatus>()
    for (const s of servers) {
      map.set(s.id, effectiveServerStatus(s, checkingIds))
    }
    return map
  }, [servers, checkingIds])

  const counts = useMemo(() => {
    let ready = 0
    let newKey = 0
    let signin = 0
    let changed = 0
    let unreachable = 0
    for (const s of servers) {
      const st = statusById.get(s.id) ?? 'unchecked'
      if (st === 'ready') ready += 1
      else if (st === 'new_host_key') newKey += 1
      else if (st === 'signin_failed') signin += 1
      else if (st === 'host_key_changed') changed += 1
      else if (st === 'unreachable') unreachable += 1
    }
    return {
      total: servers.length,
      ready,
      newKey,
      signin,
      changed,
      needsYou: newKey + signin + changed,
      unreachable,
    }
  }, [servers, statusById])

  const effectiveOnlyNeedsYou = onlyNeedsYou && counts.needsYou > 0

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return servers.filter((s) => {
      if (effectiveOnlyNeedsYou) {
        const st = statusById.get(s.id) ?? 'unchecked'
        if (!isNeedsYouStatus(st)) return false
      }
      if (groupFilter === OTHER_GROUP_SENTINEL) {
        if (s.groups.length > 0) return false
      } else if (groupFilter !== 'all') {
        if (s.groups[0] !== groupFilter && !s.groups.includes(groupFilter)) return false
      }
      if (q) {
        const hay =
          `${s.alias} ${s.host} ${s.username} ${s.groups.join(' ')} ${s.note}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [servers, search, groupFilter, effectiveOnlyNeedsYou, statusById])

  const groupedServers = useMemo(() => {
    const buckets = new Map<string, ManagedSshServer[]>()
    const ungrouped: ManagedSshServer[] = []
    for (const s of filtered) {
      const primary = s.groups[0]
      if (primary) {
        const list = buckets.get(primary)
        if (list) list.push(s)
        else buckets.set(primary, [s])
      } else {
        ungrouped.push(s)
      }
    }
    const groups: { key: string; label?: string; items: ManagedSshServer[] }[] = []
    for (const name of [...buckets.keys()].sort((a, b) => a.localeCompare(b))) {
      groups.push({ key: name, label: name, items: buckets.get(name)! })
    }
    if (ungrouped.length > 0) {
      // Show "Other" when there are named groups; otherwise keep a single unlabeled card.
      const showOtherHeader = groups.length > 0 || allGroups.length > 0
      groups.push({
        key: OTHER_GROUP_SENTINEL,
        label: showOtherHeader ? t('sshServers.groups.other') : undefined,
        items: ungrouped,
      })
    }
    return groups
  }, [filtered, allGroups.length, t])

  const runChecks = useCallback(
    async (ids: string[], showBatchBanner = false) => {
      const unique = [...new Set(ids)]
      if (unique.length === 0) return

      // Re-open any previously dismissed new-host-key drawer when explicitly re-checking.
      setDismissedNewKeyIds((prev) => {
        if (prev.size === 0) return prev
        const next = new Set(prev)
        for (const id of unique) next.delete(id)
        return next
      })
      setCheckingIds((prev) => {
        const next = new Set(prev)
        for (const id of unique) next.add(id)
        return next
      })

      const useBanner = showBatchBanner || unique.length > 1
      const runId = ++nextBatchRunId
      if (useBanner) {
        setBatchCheck({ runId, total: unique.length, done: 0, ready: 0 })
      }

      const queue = [...unique]
      const workerCount = Math.min(CHECK_CONCURRENCY, queue.length)
      const worker = async (): Promise<void> => {
        while (queue.length > 0) {
          const id = queue.shift()
          if (!id) break
          let isReady = false
          try {
            const results = await scope.request('ssh.probeServers', { serverIds: [id] })
            isReady = results[0]?.status === 'verified'
          } catch (err) {
            if (unique.length === 1) {
              toast(err instanceof Error ? err.message : String(err))
            }
          } finally {
            setCheckingIds((prev) => {
              const next = new Set(prev)
              next.delete(id)
              return next
            })
            if (useBanner) {
              setBatchCheck((prev) =>
                prev && prev.runId === runId
                  ? {
                      runId,
                      total: prev.total,
                      done: prev.done + 1,
                      ready: prev.ready + (isReady ? 1 : 0),
                    }
                  : prev,
              )
            }
          }
        }
      }

      await Promise.all(Array.from({ length: workerCount }, () => worker()))

      if (useBanner) {
        setBatchCheck((prev) => (prev && prev.runId === runId ? null : prev))
      }
      // Refresh vault snapshot in case push event is slightly delayed on remote hosts.
      void refreshSshVault(scope)
    },
    [scope],
  )

  const handleTrustHostKey = async (
    server: ManagedSshServer,
    entry: SshTrustHostKeyEntry,
  ): Promise<void> => {
    setTrustBusyId(server.id)
    try {
      await scope.api.sshVault.trustHostKeys([entry])
      setDismissedNewKeyIds((prev) => {
        const next = new Set(prev)
        next.delete(server.id)
        return next
      })
      await runChecks([server.id])
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err))
    } finally {
      setTrustBusyId(null)
    }
  }

  const handleSwitchSignIn = async (
    server: ManagedSshServer,
    mode: 'ssh_config' | 'credential',
    credentialId: string | null,
  ): Promise<void> => {
    try {
      await scope.api.sshVault.upsertServer({
        id: server.id,
        alias: server.alias,
        host: server.host,
        port: server.port,
        username: server.username,
        groups: server.groups,
        tier: server.tier,
        jumpServerId: server.jumpServerId,
        proxyJump: server.proxyJump,
        configFile: server.configFile,
        source: server.source,
        signIn: mode,
        credentialId: mode === 'ssh_config' ? null : credentialId,
        note: server.note,
      })
      await runChecks([server.id])
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err))
    }
  }

  const handleDeleteServer = async (server: ManagedSshServer): Promise<void> => {
    try {
      await scope.api.sshVault.deleteServers([server.id])
      toast(t('sshServers.toast.removed', { count: 1 }))
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err))
    }
  }

  const handleRevokeLease = async (lease?: SshAccessLease): Promise<void> => {
    try {
      await scope.request('ssh.revokeLease', buildSshRevokeLeaseParams(lease))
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

  const handleCopyBoth = (expected?: string, received?: string): void => {
    const lines = [
      expected ? `${t('sshServers.fingerprint.expected')}: ${expected}` : null,
      received ? `${t('sshServers.fingerprint.received')}: ${received}` : null,
    ].filter(Boolean)
    if (lines.length === 0) return
    void navigator.clipboard.writeText(lines.join('\n')).then(
      () => toast(t('sshServers.toast.copiedBoth')),
      (err: unknown) => toast(err instanceof Error ? err.message : String(err)),
    )
  }

  // Page subtitle summary
  const pageSubtitle = useMemo(() => {
    if (counts.total === 0) return t('sshServers.page.emptySub')
    if (batchCheck) return t('sshServers.page.totalOnly', { count: counts.total })
    if (counts.ready === counts.total) {
      return t('sshServers.page.allReady', { count: counts.total })
    }
    const parts = [t('sshServers.page.totalOnly', { count: counts.total })]
    if (counts.ready > 0) parts.push(t('sshServers.page.readyPart', { count: counts.ready }))
    if (counts.needsYou > 0)
      parts.push(t('sshServers.page.needYouPart', { count: counts.needsYou }))
    if (counts.unreachable > 0) {
      parts.push(t('sshServers.page.unreachablePart', { count: counts.unreachable }))
    }
    return parts.join(' · ')
  }, [counts, batchCheck, t])

  // Needs-you breakdown text
  const needsYouDetail = useMemo(() => {
    const bits: string[] = []
    if (counts.newKey > 0) bits.push(t('sshServers.summary.newKey', { count: counts.newKey }))
    if (counts.signin > 0) bits.push(t('sshServers.summary.signin', { count: counts.signin }))
    if (counts.changed > 0) bits.push(t('sshServers.summary.changed', { count: counts.changed }))
    if (bits.length === 0) return ''
    return t('sshServers.summary.join', { list: bits.join(t('sshServers.summary.sep')) })
  }, [counts, t])

  const groupFilterLabel =
    groupFilter === 'all'
      ? t('sshServers.filter.allGroups')
      : groupFilter === OTHER_GROUP_SENTINEL
        ? t('sshServers.groups.other')
        : groupFilter

  const batchPct = batchCheck
    ? Math.max(8, Math.round((batchCheck.done / Math.max(1, batchCheck.total)) * 100))
    : 0

  const configHintNote = (
    <GroupNote>
      <Trans
        i18nKey="sshServers.page.configHint"
        ns="settings"
        components={{ code: <code className="ss-code" /> }}
      />
    </GroupNote>
  )

  return (
    <div>
      <button type="button" onClick={() => settingsBack()} className="k-back">
        <Icon icon={ArrowLeft01Icon} size={14} />
        {t('sections.devtools')}
      </button>

      <PageHeader title={t('sections.ssh-servers')}>{pageSubtitle}</PageHeader>

      {servers.length > 0 && (
        <div className="ss-bar">
          <label className="ss-search">
            <Icon icon={Search01Icon} size={14} />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('sshServers.filter.searchShort')}
              className="h-(--button-height) w-full min-w-0 rounded-lg border border-input bg-card px-2.75 py-1 text-control shadow-field outline-none placeholder:text-placeholder focus:border-(--control-on)"
            />
          </label>

          {(allGroups.length > 0 || groupFilter !== 'all') && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <button type="button" className="ss-plain">
                    <span>{groupFilterLabel}</span>
                    <Icon icon={ArrowDown01Icon} size={14} />
                  </button>
                }
              />
              <DropdownMenuContent align="start" className="w-[180px]">
                <DropdownMenuItem onClick={() => setGroupFilter('all')}>
                  <span className="ss-mi-text">
                    <b>{t('sshServers.filter.allGroups')}</b>
                  </span>
                  {groupFilter === 'all' && <Icon icon={Tick02Icon} size={14} />}
                </DropdownMenuItem>
                {allGroups.map((g) => (
                  <DropdownMenuItem key={g} onClick={() => setGroupFilter(g)}>
                    <span className="ss-mi-text">
                      <b>{g}</b>
                    </span>
                    {groupFilter === g && <Icon icon={Tick02Icon} size={14} />}
                  </DropdownMenuItem>
                ))}
                {hasUngrouped && allGroups.length > 0 && (
                  <DropdownMenuItem onClick={() => setGroupFilter(OTHER_GROUP_SENTINEL)}>
                    <span className="ss-mi-text">
                      <b>{t('sshServers.groups.other')}</b>
                    </span>
                    {groupFilter === OTHER_GROUP_SENTINEL && <Icon icon={Tick02Icon} size={14} />}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          <div className="ss-bar-actions">
            {!batchCheck && (
              <SetButton
                type="button"
                variant="secondary"
                size="md"
                icon={<Icon icon={RefreshIcon} size={14} />}
                onClick={() =>
                  void runChecks(
                    servers.map((s) => s.id),
                    true,
                  )
                }
              >
                {t('sshServers.actions.checkAll')}
              </SetButton>
            )}
            <SetButton
              type="button"
              variant="primary"
              size="md"
              icon={<Icon icon={Add01Icon} size={14} />}
              onClick={() => setAddOpen(true)}
            >
              {t('sshServers.actions.addServers')}
            </SetButton>
          </div>
        </div>
      )}

      {error && (
        <div className="ss-summary">
          <div className="k-alert" data-tone="red">
            <Icon icon={AlertCircleIcon} size={18} />
            <span className="k-alert__body">
              <b>{error}</b>
            </span>
          </div>
        </div>
      )}

      {batchCheck && (
        <div className="ss-progress" role="status" aria-live="polite">
          <span className="ss-progress__lead">
            <TurnDots phase="working" className="size-3" />
          </span>
          <span className="ss-progress__text">
            <b>{t('sshServers.checking.title', { count: batchCheck.total })}</b>
            <small>{t('sshServers.checking.sub', { ready: batchCheck.ready })}</small>
          </span>
          <span className="ss-progress__bar" aria-hidden>
            <i style={{ width: `${batchPct}%` }} />
          </span>
        </div>
      )}

      {!batchCheck && counts.needsYou > 0 && (
        <div className="ss-summary">
          <div className="k-alert" data-tone="amber">
            <Icon icon={Alert02Icon} size={18} />
            <span className="k-alert__body">
              <b>{t('sshServers.summary.title', { count: counts.needsYou })}</b>
              {needsYouDetail && <small>{needsYouDetail}</small>}
            </span>
            <span className="ss-acts">
              <SetButton
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setOnlyNeedsYou((v) => !v)}
              >
                {effectiveOnlyNeedsYou
                  ? t('sshServers.summary.showAll')
                  : t('sshServers.summary.showOnlyThese')}
              </SetButton>
            </span>
          </div>
        </div>
      )}

      <div className="k-groups">
        {loading && !loaded ? (
          <div
            role="status"
            className="flex items-center justify-center gap-2 rounded-2xl border border-border-subtle bg-subtle py-10 text-hint text-secondary"
          >
            <TurnDots phase="working" className="size-3.5" />
            <span>{t('sshServers.loading')}</span>
          </div>
        ) : servers.length === 0 ? (
          <EmptyCard
            title={t('sshServers.page.emptyTitle')}
            hint={t('sshServers.page.emptyHint')}
            action={
              <SetButton
                type="button"
                variant="primary"
                size="md"
                icon={<Icon icon={Add01Icon} size={14} />}
                onClick={() => setAddOpen(true)}
              >
                {t('sshServers.actions.addServers')}
              </SetButton>
            }
          />
        ) : groupedServers.length === 0 ? (
          <EmptyCard
            title={t('sshServers.filter.noMatches')}
            action={
              (search || groupFilter !== 'all' || effectiveOnlyNeedsYou) && (
                <SetButton
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setSearch('')
                    setGroupFilter('all')
                    setOnlyNeedsYou(false)
                  }}
                >
                  {t('sshServers.summary.showAll')}
                </SetButton>
              )
            }
          />
        ) : (
          groupedServers.map((grp, idx) => {
            const isLast = idx === groupedServers.length - 1
            return (
              <Group
                key={grp.key}
                label={grp.label}
                count={grp.label ? grp.items.length : undefined}
                note={isLast ? configHintNote : undefined}
              >
                {grp.items.map((server) => (
                  <ServerRow
                    key={server.id}
                    server={server}
                    status={statusById.get(server.id) ?? 'unchecked'}
                    credentials={credentials}
                    credById={credById}
                    serverById={serverById}
                    dismissedNewKey={dismissedNewKeyIds.has(server.id)}
                    trustBusy={trustBusyId === server.id}
                    onCheck={() => void runChecks([server.id])}
                    onEdit={() => setEditingServer(server)}
                    onRemove={() => void handleDeleteServer(server)}
                    onTrust={(entry) => void handleTrustHostKey(server, entry)}
                    onDismissNewKey={() =>
                      setDismissedNewKeyIds((prev) => new Set(prev).add(server.id))
                    }
                    onSwitchSignIn={(mode, credId) => void handleSwitchSignIn(server, mode, credId)}
                    onCreateCredential={(kind) => setQuickCred({ server, kind })}
                    onCopyBoth={handleCopyBoth}
                  />
                ))}
              </Group>
            )
          })
        )}

        {leases.length > 0 && (
          <Group
            label={t('sshServers.leases.groupTitle')}
            count={leases.length}
            actions={
              <SetButton
                type="button"
                variant="ghost"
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
              const serversText =
                lease.serverAliases.slice(0, 4).join(', ') +
                (lease.serverAliases.length > 4 ? ` +${lease.serverAliases.length - 4}` : '')
              const levelText =
                lease.level === 'exec'
                  ? t('sshServers.leases.runCommands')
                  : t('sshServers.leases.readOnly')
              const remaining = formatLeaseRemaining(
                lease.expiresAt,
                now,
                t('sshServers.leases.thisSession'),
                t,
              )
              const detailParts = [
                session?.title ? lease.agentName : null,
                serversText,
                levelText,
                remaining,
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
                        <small>{detailParts.join(' · ')}</small>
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
            {forwards.map((forward) => (
              <RowShell key={forward.id}>
                <div className="ui-sg-row">
                  <span className="k-thing">
                    <span className="k-mark ss-os" aria-hidden>
                      <Icon icon={Link01Icon} size={18} />
                    </span>
                    <span className="ui-sg-label k-lines">
                      <b className="k-row-title">{forward.serverAlias}</b>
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
            ))}
          </Group>
        )}
      </div>

      <SshImportDialog
        open={addOpen}
        servers={servers}
        credentials={credentials}
        allGroups={allGroups}
        onOpenChange={setAddOpen}
        onImported={(ids) => {
          if (ids.length > 0) void runChecks(ids, true)
        }}
      />

      <SshEditDialog
        open={editingServer !== null}
        server={editingServer}
        servers={servers}
        credentials={credentials}
        allGroups={allGroups}
        onOpenChange={(open) => {
          if (!open) setEditingServer(null)
        }}
        onSaved={(saved, shouldRecheck) => {
          if (shouldRecheck) void runChecks([saved.id])
        }}
        onCreateCredential={(srv, kind) => setQuickCred({ server: srv, kind })}
      />

      <SshCredentialQuickDialog
        open={quickCred !== null}
        kind={quickCred?.kind ?? 'password'}
        server={quickCred?.server ?? null}
        plainTextSecrets={plainTextSecrets}
        onOpenChange={(open) => {
          if (!open) setQuickCred(null)
        }}
        onSaved={(serverId) => {
          void runChecks([serverId])
        }}
      />
    </div>
  )
}

function ServerRow({
  server,
  status,
  credentials,
  credById,
  serverById,
  dismissedNewKey,
  trustBusy,
  onCheck,
  onEdit,
  onRemove,
  onTrust,
  onDismissNewKey,
  onSwitchSignIn,
  onCreateCredential,
  onCopyBoth,
}: {
  server: ManagedSshServer
  status: SshRowDisplayStatus
  credentials: SshCredentialMeta[]
  credById: Map<string, SshCredentialMeta>
  serverById: Map<string, ManagedSshServer>
  dismissedNewKey: boolean
  trustBusy: boolean
  onCheck: () => void
  onEdit: () => void
  onRemove: () => void
  onTrust: (entry: SshTrustHostKeyEntry) => void
  onDismissNewKey: () => void
  onSwitchSignIn: (mode: 'ssh_config' | 'credential', credentialId: string | null) => void
  onCreateCredential: (kind: SshQuickCredentialKind) => void
  onCopyBoth: (expected?: string, received?: string) => void
}) {
  const { t } = useTranslation('settings')
  const { t: tSsh } = useTranslation('ssh')
  const mode = serverSignInMode(server)
  const fromConfig = isConfigSshServer(server)
  const cred = server.credentialId ? credById.get(server.credentialId) : undefined
  const jumpLabel =
    (server.jumpServerId ? serverById.get(server.jumpServerId)?.alias : undefined) ??
    server.proxyJump

  // Show sign-in method on the row ONLY when it is not SSH config.
  const authSummary = mode !== 'ssh_config' ? formatCredentialRowSummary(cred, t) : null
  const osLogo = serverOsLogo(server.remoteOs)

  const offered = server.lastCheck?.offeredKey
  const expected = server.lastCheck?.expectedKey
  const rawError = probeRawErrorText(server)
  const checkStamp = server.lastCheck?.checkedAt ?? 0
  const [expandedRawStamp, setExpandedRawStamp] = useState<number | null>(null)
  const rawOpen = expandedRawStamp !== null && expandedRawStamp === checkStamp

  const showNewKeyFix = status === 'new_host_key' && !dismissedNewKey && Boolean(offered)
  const showNewKeyFallbackFix = status === 'new_host_key' && !offered
  const showSigninFix = status === 'signin_failed'
  const showChangedFix = status === 'host_key_changed' && Boolean(offered)
  const showChangedFallbackFix = status === 'host_key_changed' && !offered
  const showUnreachableFix = status === 'unreachable'

  const unreachableLabel = formatUnreachableStatusLabel(server, t, tSsh)
  const signinLabel = formatSignInStatusLabel(server, t, tSsh)

  const rawErrorToggle = rawError ? (
    <button
      type="button"
      className="ss-raw-toggle"
      aria-expanded={rawOpen}
      onClick={() => setExpandedRawStamp((prev) => (prev === checkStamp ? null : checkStamp))}
    >
      <Icon icon={ArrowRight01Icon} size={13} />
      <span>{tSsh('probeError.rawToggle')}</span>
    </button>
  ) : null

  const rawErrorPanel =
    rawError && rawOpen ? (
      <div className="ss-raw-error">
        <pre data-selectable="">{rawError}</pre>
        <CopyAction text={rawError} label={tSsh('probeError.copyRawError')} />
      </div>
    ) : null

  return (
    <div className="k-row ss-server" data-dim={status === 'git_only' ? '' : undefined}>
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
                <span className="k-name">{server.alias}</span>
                {server.tier === 'production' && (
                  <span className="ss-prod">{t('sshServers.badges.production')}</span>
                )}
              </span>
            </b>
            <small>
              <span className="ss-addr">{formatServerAddress(server)}</span>
              {jumpLabel ? ` · ${t('sshServers.row.via', { jump: jumpLabel })}` : ''}
              {authSummary ? ` · ${authSummary}` : ''}
            </small>
          </span>
        </span>

        <span className="k-end">
          <ServerStatusMark
            status={status}
            signinLabel={signinLabel}
            unreachableLabel={unreachableLabel}
          />
          <span className="ss-tools">
            <IconAction
              label={t('sshServers.actions.check')}
              icon={RefreshIcon}
              disabled={status === 'checking'}
              onClick={onCheck}
            />
            <IconAction label={t('sshServers.actions.edit')} icon={Edit02Icon} onClick={onEdit} />
            <IconAction
              label={t('sshServers.actions.remove')}
              icon={Delete02Icon}
              danger
              onClick={onRemove}
            />
          </span>
        </span>
      </div>

      {showNewKeyFix && offered && (
        <div className="ss-fix">
          <p>
            <Trans
              i18nKey="sshServers.fix.newKeyDesc"
              ns="settings"
              values={{ alias: server.alias }}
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
              variant="primary"
              size="sm"
              loading={trustBusy}
              onClick={() =>
                onTrust({
                  serverId: server.id,
                  algorithm: offered.algorithm,
                  fingerprint: offered.fingerprint,
                  publicKeyBase64: offered.publicKeyBase64,
                  hostPattern: offered.hostPattern,
                })
              }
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

      {showNewKeyFallbackFix && (
        <div className="ss-fix">
          <p>{formatProbeErrorSummary(server, t, tSsh)}</p>
          <span className="ss-acts">
            <button type="button" className="ss-link" onClick={onCheck}>
              {t('sshServers.fix.checkAgain')}
            </button>
            {rawErrorToggle}
          </span>
          {rawErrorPanel}
        </div>
      )}

      {showSigninFix && (
        <div className="ss-fix">
          <p>{formatSignInFailureReason(server, t, tSsh)}</p>
          <span className="ss-acts">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <button
                    type="button"
                    className="ui-buttonc"
                    data-variant="secondary"
                    data-size="sm"
                  >
                    <span className="ui-buttonc__label">{t('sshServers.fix.signInWith')}</span>
                  </button>
                }
              />
              <DropdownMenuContent align="start" className="w-[264px]">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>
                    {t('sshServers.signIn.menuTitle', { alias: server.alias })}
                  </DropdownMenuLabel>
                  {fromConfig && (
                    <DropdownMenuItem onClick={() => onSwitchSignIn('ssh_config', null)}>
                      <Icon icon={ServerStack02Icon} size={15} />
                      <span className="ss-mi-text">
                        <b>{t('sshServers.signIn.sshConfig')}</b>
                        {mode === 'ssh_config' && (
                          <small>{t('sshServers.signIn.failedJustNow')}</small>
                        )}
                      </span>
                      {mode === 'ssh_config' && <Icon icon={Tick02Icon} size={14} />}
                    </DropdownMenuItem>
                  )}
                  {credentials.map((item) => {
                    const active = mode === 'credential' && server.credentialId === item.id
                    return (
                      <DropdownMenuItem
                        key={item.id}
                        onClick={() => onSwitchSignIn('credential', item.id)}
                      >
                        <Icon
                          icon={
                            item.authType === 'managed_password'
                              ? SquareLockPasswordIcon
                              : Key01Icon
                          }
                          size={15}
                        />
                        <span className="ss-mi-text">
                          <b>{item.name}</b>
                          <small>{formatCredentialType(item, t)}</small>
                        </span>
                        {active && <Icon icon={Tick02Icon} size={14} />}
                      </DropdownMenuItem>
                    )
                  })}
                </DropdownMenuGroup>
                {(fromConfig || credentials.length > 0) && <DropdownMenuSeparator />}
                <DropdownMenuItem onClick={() => onCreateCredential('password')}>
                  <Icon icon={Add01Icon} size={15} />
                  <span className="ss-mi-text">
                    <b>{t('sshServers.signIn.newPassword')}</b>
                  </span>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => onCreateCredential('key')}>
                  <Icon icon={Add01Icon} size={15} />
                  <span className="ss-mi-text">
                    <b>{t('sshServers.signIn.newKey')}</b>
                  </span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <button type="button" className="ss-link" onClick={onCheck}>
              {t('sshServers.fix.checkAgain')}
            </button>
            {rawErrorToggle}
          </span>
          {rawErrorPanel}
        </div>
      )}

      {showUnreachableFix && (
        <div className="ss-fix">
          <p>{formatProbeErrorSummary(server, t, tSsh)}</p>
          <span className="ss-acts">
            <button type="button" className="ss-link" onClick={onCheck}>
              {t('sshServers.fix.checkAgain')}
            </button>
            {rawErrorToggle}
          </span>
          {rawErrorPanel}
        </div>
      )}

      {showChangedFix && offered && (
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
            </span>
            <span className="ss-acts">
              <SetButton
                type="button"
                variant="secondary"
                size="sm"
                loading={trustBusy}
                onClick={() =>
                  onTrust({
                    serverId: server.id,
                    algorithm: offered.algorithm,
                    fingerprint: offered.fingerprint,
                    publicKeyBase64: offered.publicKeyBase64,
                    hostPattern: offered.hostPattern,
                  })
                }
              >
                {t('sshServers.fix.trustNewKey')}
              </SetButton>
              <SetButton
                type="button"
                variant="ghost"
                size="sm"
                disabled={trustBusy}
                onClick={() => onCopyBoth(expected?.fingerprint, offered.fingerprint)}
              >
                {t('sshServers.fix.copyBoth')}
              </SetButton>
            </span>
          </div>
        </div>
      )}
      {showChangedFallbackFix && (
        <div className="ss-fix">
          <p>{formatProbeErrorSummary(server, t, tSsh)}</p>
          <span className="ss-acts">
            <button type="button" className="ss-link" onClick={onCheck}>
              {t('sshServers.fix.checkAgain')}
            </button>
            {rawErrorToggle}
          </span>
          {rawErrorPanel}
        </div>
      )}
    </div>
  )
}

function ServerStatusMark({
  status,
  signinLabel,
  unreachableLabel,
}: {
  status: SshRowDisplayStatus
  signinLabel: string
  unreachableLabel: string
}) {
  const { t } = useTranslation('settings')

  if (status === 'ready') {
    const label = t('sshServers.status.ready')
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="ss-status" data-kind="ready" aria-label={label}>
              <i />
            </span>
          }
        />
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    )
  }

  if (status === 'checking') {
    const label = t('sshServers.status.checking')
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="ss-status" data-kind="checking" aria-label={label}>
              <TurnDots phase="working" className="size-3" />
            </span>
          }
        />
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    )
  }

  if (status === 'signin_failed') {
    return (
      <span className="ss-status" data-kind="signin">
        <i />
        {signinLabel}
      </span>
    )
  }

  if (status === 'new_host_key') {
    return (
      <span className="ss-status" data-kind="newkey">
        <i />
        {t('sshServers.status.newHostKey')}
      </span>
    )
  }

  if (status === 'host_key_changed') {
    return (
      <span className="ss-status" data-kind="changed">
        <i />
        {t('sshServers.status.hostKeyChanged')}
      </span>
    )
  }

  if (status === 'unreachable') {
    return (
      <span className="ss-status" data-kind="down">
        <i />
        {unreachableLabel}
      </span>
    )
  }

  if (status === 'git_only') {
    return (
      <span className="ss-status" data-kind="git">
        <i />
        {t('sshServers.status.gitOnly')}
      </span>
    )
  }

  return (
    <span className="ss-status" data-kind="unchecked">
      <i />
      {t('sshServers.status.unchecked')}
    </span>
  )
}
