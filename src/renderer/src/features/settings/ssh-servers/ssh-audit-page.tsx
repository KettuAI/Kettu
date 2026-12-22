// Host-local Managed SSH Audit Log sub-page inside Settings › SSH Servers.
// Supports filtering by action type and free-text query, plus one-click JSONL export.

import { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft01Icon,
  Download01Icon,
  RefreshIcon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { sshServerDisplayName, type SshAuditAction, type SshAuditRecord } from '@shared/ssh-vault'
import { Icon } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { cn } from '@renderer/lib/utils'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostSshState } from '@renderer/stores/ssh-vault'
import { settingsBack } from '@renderer/stores/view'
import { SetButton } from '../controls'
import { SshSelect, type SshSelectOption } from './ssh-select'
import { takePendingAuditQuery } from './ssh-audit-query'

const ACTION_FILTERS: readonly ('all' | SshAuditAction)[] = [
  'all',
  'exec',
  'read_file',
  'list_ports',
  'port_forward',
  'grant',
  'revoke',
  'blocked',
]

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString(undefined, {
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  } catch {
    return String(ts)
  }
}

export function SshAuditPage() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const { api } = scope
  const { snapshot } = useHostSshState(scope.hostId)
  // The log records aliases; it shows each server's current name.
  const nameOf = useMemo(() => {
    const byAlias = new Map(
      (snapshot?.servers ?? []).map((s) => [s.alias.toLowerCase(), sshServerDisplayName(s)]),
    )
    return (alias: string) => byAlias.get(alias.toLowerCase()) ?? alias
  }, [snapshot])

  const [action, setAction] = useState<'all' | SshAuditAction>('all')
  const [query, setQuery] = useState(takePendingAuditQuery)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [records, setRecords] = useState<SshAuditRecord[]>([])
  const [settledKey, setSettledKey] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)

  const actionFilterOptions = useMemo<SshSelectOption<'all' | SshAuditAction>[]>(
    () =>
      ACTION_FILTERS.map((kind) => ({
        value: kind,
        label: t(`sshServers.audit.actions.${kind}`),
      })),
    [t],
  )

  const requestKey = `${action}\0${query.trim()}\0${reloadNonce}`
  const loading = settledKey !== requestKey

  useEffect(() => {
    let cancelled = false
    const trimmed = query.trim()
    void api.sshVault
      .queryAudit({
        action,
        ...(trimmed ? { query: trimmed } : {}),
        limit: 200,
      })
      .then(
        (next) => {
          if (cancelled) return
          setRecords(next)
          setSettledKey(requestKey)
        },
        (error: unknown) => {
          if (cancelled) return
          toast(error instanceof Error ? error.message : String(error))
          setSettledKey(requestKey)
        },
      )
    return () => {
      cancelled = true
    }
  }, [api, action, query, requestKey])

  const handleExport = async (): Promise<void> => {
    setExporting(true)
    try {
      const jsonl = await api.sshVault.exportAudit()
      const blob = new Blob([jsonl], { type: 'application/x-ndjson;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `kettu-ssh-audit-${new Date().toISOString().slice(0, 10)}.jsonl`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
      toast(t('sshServers.audit.exported'))
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error))
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div>
        <button type="button" onClick={() => settingsBack()} className="k-back">
          <Icon icon={ArrowLeft01Icon} size={14} />
          {t('sections.ssh-servers')}
        </button>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="ui-as-page-title">{t('sshServers.audit.title')}</h1>
            <p className="ui-as-page-sub k-page-sub">{t('sshServers.audit.subtitle')}</p>
          </div>
          <div className="flex items-center gap-2">
            <SetButton
              type="button"
              variant="secondary"
              size="md"
              disabled={loading}
              icon={<Icon icon={RefreshIcon} size={14} />}
              onClick={() => setReloadNonce((n) => n + 1)}
            >
              {t('sshServers.audit.refresh')}
            </SetButton>
            <SetButton
              type="button"
              variant="secondary"
              size="md"
              disabled={exporting}
              icon={<Icon icon={Download01Icon} size={14} />}
              onClick={() => void handleExport()}
            >
              {t('sshServers.audit.export')}
            </SetButton>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-52 flex-1">
          <HugeiconsIcon
            icon={Search01Icon}
            size={14}
            strokeWidth={1.8}
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-tertiary"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('sshServers.audit.searchPlaceholder')}
            className="h-8 w-full rounded-lg border border-border-default bg-surface pr-2.5 pl-8 text-hint text-foreground outline-none focus:border-(--focus)"
          />
        </div>

        <SshSelect
          value={action}
          options={actionFilterOptions}
          onValueChange={setAction}
          ariaLabel={t('sshServers.audit.actionFilterLabel')}
          triggerClassName="min-w-32 max-w-52 text-hint text-foreground"
        />
      </div>

      {loading ? (
        <div
          role="status"
          className="flex items-center justify-center gap-2 rounded-2xl border border-border-subtle bg-subtle py-10 text-hint text-secondary"
        >
          <TurnDots phase="working" className="size-3.5" />
          <span>{t('sshServers.audit.loading')}</span>
        </div>
      ) : records.length === 0 ? (
        <div className="rounded-2xl border border-border-default bg-surface p-8 text-center text-hint text-secondary">
          {t('sshServers.audit.empty')}
        </div>
      ) : (
        <div className="divide-y divide-border-subtle overflow-hidden rounded-2xl border border-border-default bg-surface">
          {records.map((rec) => {
            const isDanger = rec.action === 'blocked' || !rec.ok
            const isSuccess = rec.ok && rec.action !== 'blocked'
            return (
              <div key={rec.id} className="flex flex-col gap-1 px-4 py-3 text-hint">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={cn(
                      'rounded-md px-1.5 py-0.5 text-[calc(11px*var(--ui-scale))] font-medium',
                      isDanger
                        ? 'bg-(--danger-tint) text-(--danger)'
                        : isSuccess
                          ? 'bg-(--success-tint) text-(--success)'
                          : 'bg-subtle text-secondary',
                    )}
                  >
                    {t(`sshServers.audit.actions.${rec.action}`)}
                  </span>
                  <span className="font-mono text-[calc(12px*var(--ui-scale))] font-medium text-foreground">
                    {rec.servers.map(nameOf).join(', ')}
                  </span>
                  {rec.tier === 'production' && (
                    <span className="rounded bg-(--danger-tint) px-1.5 py-0.5 text-[calc(10px*var(--ui-scale))] font-semibold text-(--danger)">
                      PROD
                    </span>
                  )}
                  <span className="ml-auto font-mono text-[calc(11px*var(--ui-scale))] text-tertiary tabular-nums">
                    {formatTime(rec.timestamp)}
                  </span>
                </div>
                {(rec.command || rec.path) && (
                  <p className="rounded-md bg-(--bg-code-block) px-2 py-1 font-mono text-[calc(11px*var(--ui-scale))] break-words text-foreground">
                    {rec.command ?? rec.path}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-2 text-[calc(12px*var(--ui-scale))] text-secondary">
                  <span>{rec.summary}</span>
                  <span className="text-tertiary">· {rec.agentName}</span>
                  {rec.approvedByDevice && (
                    <span className="text-tertiary">
                      · {t('sshServers.audit.approvedBy', { device: rec.approvedByDevice })}
                    </span>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
