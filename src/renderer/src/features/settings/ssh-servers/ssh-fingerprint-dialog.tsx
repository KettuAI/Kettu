// Batch SSH host-key verification and fingerprint trust dialog.
// Separates first-time unverified keys (selectable to trust) from changed keys (red alert with
// explicit replacement confirmation), and shows Kettu's 3x3 TurnDots while probing.

import { useMemo, useState } from 'react'
import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  Shield01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { SshTestResult } from '@shared/ssh-vault'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { TurnDots } from '@renderer/features/session/turn-dots'

export function SshFingerprintDialog({
  open,
  probing,
  results,
  saving,
  onOpenChange,
  onTrust,
}: {
  open: boolean
  probing: boolean
  results: SshTestResult[]
  saving: boolean
  onOpenChange: (open: boolean) => void
  onTrust: (
    entries: { serverId: string; algorithm: string; fingerprint: string }[],
  ) => Promise<void>
}) {
  const { t } = useTranslation('settings')
  const unverified = useMemo(
    () => results.filter((r) => r.status === 'new_fingerprint' && r.fingerprint && r.algorithm),
    [results],
  )
  const mismatched = useMemo(
    () => results.filter((r) => r.status === 'mismatch' && r.fingerprint && r.algorithm),
    [results],
  )
  const verified = useMemo(() => results.filter((r) => r.status === 'verified'), [results])
  const failed = useMemo(() => results.filter((r) => r.status === 'error'), [results])

  const [deselected, setDeselected] = useState<Set<string>>(() => new Set())
  const [replacingIds, setReplacingIds] = useState<Set<string>>(() => new Set())

  const selectedNew = unverified.filter((r) => !deselected.has(r.serverId))
  const selectedReplacements = mismatched.filter((r) => replacingIds.has(r.serverId))
  const totalSelected = selectedNew.length + selectedReplacements.length

  const toggleNew = (serverId: string): void => {
    setDeselected((prev) => {
      const next = new Set(prev)
      if (next.has(serverId)) next.delete(serverId)
      else next.add(serverId)
      return next
    })
  }

  const toggleReplace = (serverId: string): void => {
    setReplacingIds((prev) => {
      const next = new Set(prev)
      if (next.has(serverId)) next.delete(serverId)
      else next.add(serverId)
      return next
    })
  }

  const handleConfirm = async (): Promise<void> => {
    const entries = [...selectedNew, ...selectedReplacements].map((item) => ({
      serverId: item.serverId,
      algorithm: item.algorithm!,
      fingerprint: item.fingerprint!,
    }))
    if (entries.length === 0) {
      onOpenChange(false)
      return
    }
    await onTrust(entries)
    setDeselected(new Set())
    setReplacingIds(new Set())
  }

  return (
    <Dialog protected surface="permission" open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <HugeiconsIcon icon={Shield01Icon} size={18} strokeWidth={1.8} />
            <span>{t('sshServers.fingerprint.title')}</span>
          </DialogTitle>
          <DialogDescription>{t('sshServers.fingerprint.description')}</DialogDescription>
        </DialogHeader>

        {probing ? (
          <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-border-subtle bg-subtle py-10 text-secondary">
            <TurnDots phase="working" className="size-4" />
            <p className="text-ui font-medium text-foreground">
              {t('sshServers.fingerprint.probing')}
            </p>
            <p className="text-hint text-secondary">{t('sshServers.fingerprint.probingHint')}</p>
          </div>
        ) : (
          <div className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto pr-1">
            {mismatched.length > 0 && (
              <div className="rounded-xl border border-(--danger-border) bg-(--danger-tint) p-3.5">
                <div className="mb-2 flex items-start gap-2 text-(--danger)">
                  <HugeiconsIcon
                    icon={Alert02Icon}
                    size={16}
                    strokeWidth={1.9}
                    className="mt-0.5 shrink-0"
                  />
                  <div className="min-w-0">
                    <p className="text-ui font-semibold">
                      {t('sshServers.fingerprint.mismatchTitle', { count: mismatched.length })}
                    </p>
                    <p className="text-hint opacity-90">
                      {t('sshServers.fingerprint.mismatchHint')}
                    </p>
                  </div>
                </div>
                <div className="flex flex-col gap-2">
                  {mismatched.map((item) => {
                    const armed = replacingIds.has(item.serverId)
                    return (
                      <div
                        key={item.serverId}
                        className="rounded-lg border border-(--danger-border) bg-surface p-2.5 text-hint"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-foreground">
                            {item.alias}
                          </span>
                          <Button
                            type="button"
                            size="xs"
                            variant={armed ? 'destructive' : 'destructive-outline'}
                            onClick={() => toggleReplace(item.serverId)}
                          >
                            {armed
                              ? t('sshServers.fingerprint.replaceArmed')
                              : t('sshServers.fingerprint.replaceKey')}
                          </Button>
                        </div>
                        <div className="mt-1.5 grid gap-1 font-mono text-[11px] break-all">
                          <div className="text-secondary">
                            <span className="font-sans font-medium text-tertiary">
                              {t('sshServers.fingerprint.expected')}:{' '}
                            </span>
                            {item.expectedFingerprint}
                          </div>
                          <div className="text-(--danger)">
                            <span className="font-sans font-medium">
                              {t('sshServers.fingerprint.received')}:{' '}
                            </span>
                            {item.algorithm} {item.fingerprint}
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            {unverified.length > 0 && (
              <div className="flex flex-col gap-2">
                <p className="text-hint font-medium text-secondary">
                  {t('sshServers.fingerprint.newKeysTitle', { count: unverified.length })}
                </p>
                <div className="divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-default bg-surface">
                  {unverified.map((item) => {
                    const checked = !deselected.has(item.serverId)
                    return (
                      <label
                        key={item.serverId}
                        className="flex cursor-pointer items-start gap-2.5 px-3 py-2.5 hover:bg-hover"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleNew(item.serverId)}
                          className="mt-0.5 size-4 rounded border-border-strong accent-(--focus)"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-ui font-medium text-foreground">
                              {item.alias}
                            </span>
                            <span className="rounded bg-subtle px-1.5 py-0.5 font-mono text-[11px] text-secondary">
                              {item.algorithm}
                            </span>
                            {item.latencyMs !== undefined && (
                              <span className="ml-auto font-mono text-[11px] text-tertiary tabular-nums">
                                {item.latencyMs} ms
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 font-mono text-[11px] break-all text-secondary">
                            {item.fingerprint}
                          </p>
                        </div>
                      </label>
                    )
                  })}
                </div>
              </div>
            )}

            {verified.length > 0 && (
              <div className="rounded-xl border border-border-subtle bg-(--success-tint) px-3 py-2.5">
                <div className="flex items-center gap-2 text-hint font-medium text-(--success)">
                  <HugeiconsIcon icon={CheckmarkCircle02Icon} size={15} strokeWidth={1.9} />
                  <span>
                    {t('sshServers.fingerprint.verifiedSummary', { count: verified.length })}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {verified.map((item) => (
                    <span
                      key={item.serverId}
                      className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                    >
                      {item.alias}
                      {item.latencyMs !== undefined ? ` (${item.latencyMs}ms)` : ''}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {failed.length > 0 && (
              <div className="rounded-xl border border-border-subtle bg-(--warning-tint) px-3 py-2.5">
                <p className="text-hint font-medium text-(--warning)">
                  {t('sshServers.fingerprint.failedSummary', { count: failed.length })}
                </p>
                <ul className="mt-1.5 flex flex-col gap-1 text-[12px] text-secondary">
                  {failed.map((item) => (
                    <li key={item.serverId} className="flex items-baseline gap-2">
                      <span className="font-mono font-medium text-foreground">{item.alias}</span>
                      <span className="truncate">{item.error}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" size="dialog" onClick={() => onOpenChange(false)}>
            {t('sshServers.actions.close')}
          </Button>
          {!probing && totalSelected > 0 && (
            <Button
              type="button"
              size="dialog"
              disabled={saving}
              onClick={() => void handleConfirm()}
            >
              {saving ? (
                <TurnDots phase="working" className="size-3" />
              ) : (
                <HugeiconsIcon icon={Tick02Icon} size={14} strokeWidth={2} />
              )}
              <span>{t('sshServers.fingerprint.trustSelected', { count: totalSelected })}</span>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
