// Floating bottom-right tray showing active and recent remote file downloads & uploads.

import { useEffect } from 'react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Download01Icon,
  FileUploadIcon,
  FolderOpenIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { RemoteTransferItem } from '@shared/remote/transfers'
import { isWeb } from '@renderer/lib/platform'
import { formatStorageBytes } from '@renderer/stores/remote-data-services'
import {
  cancelTransfer,
  clearCompletedTransfers,
  dismissTransfer,
  startTransferListener,
  toggleTransferTray,
  useTransfersStore,
} from '@renderer/stores/transfers'

function progressPercent(item: RemoteTransferItem): number | null {
  if (item.state === 'done') return 100
  if (item.bytesTotal === null || item.bytesTotal <= 0) return null
  return Math.max(0, Math.min(100, Math.round((item.bytesDone / item.bytesTotal) * 100)))
}

function progressSummary(item: RemoteTransferItem, t: TFunction<'files'>): string {
  if (item.state === 'error') return item.error || t('transfer.error')
  if (item.state === 'cancelled') return t('transfer.cancelled')
  if (item.state === 'done') {
    const size = item.bytesTotal ?? item.bytesDone
    return size > 0
      ? t('transfer.doneWithSize', { size: formatStorageBytes(size) })
      : t('transfer.done')
  }
  if (item.bytesTotal !== null && item.bytesTotal > 0) {
    return `${formatStorageBytes(item.bytesDone)} / ${formatStorageBytes(item.bytesTotal)}`
  }
  return item.bytesDone > 0 ? formatStorageBytes(item.bytesDone) : t('transfer.starting')
}

export function TransferTray() {
  const { t } = useTranslation('files')
  const items = useTransfersStore((s) => s.items)
  const collapsed = useTransfersStore((s) => s.collapsed)

  useEffect(() => startTransferListener(), [])

  if (items.length === 0) return null

  const activeCount = items.filter((item) => item.state === 'running').length
  const hasFinished = items.some((item) => item.state !== 'running')

  return (
    <aside
      aria-label={t('transfer.trayTitle')}
      className="fixed right-4 bottom-4 z-40 w-80 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-border bg-card text-foreground shadow-lg"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs font-medium text-foreground"
          onClick={toggleTransferTray}
        >
          <HugeiconsIcon
            icon={collapsed ? ArrowUp01Icon : ArrowDown01Icon}
            size={14}
            strokeWidth={2}
            className="shrink-0 text-tertiary"
            aria-hidden
          />
          <span className="truncate">
            {activeCount > 0
              ? t('transfer.activeCount', { count: activeCount })
              : t('transfer.trayTitle')}
          </span>
        </button>
        {hasFinished && (
          <button
            type="button"
            className="shrink-0 rounded px-1.5 py-0.5 text-xs text-tertiary transition-colors hover:bg-muted hover:text-foreground"
            onClick={clearCompletedTransfers}
          >
            {t('transfer.clearDone')}
          </button>
        )}
      </div>
      {!collapsed && (
        <ul className="max-h-64 divide-y divide-border overflow-y-auto">
          {items.map((item) => {
            const pct = progressPercent(item)
            const canReveal =
              !isWeb &&
              item.direction === 'download' &&
              item.state === 'done' &&
              Boolean(item.savedPath)
            return (
              <li key={item.id} className="flex flex-col gap-1.5 px-3 py-2.5">
                <div className="flex items-center gap-2">
                  <HugeiconsIcon
                    icon={
                      item.state === 'done'
                        ? CheckmarkCircle02Icon
                        : item.direction === 'upload'
                          ? FileUploadIcon
                          : Download01Icon
                    }
                    size={15}
                    strokeWidth={1.9}
                    className={
                      item.state === 'done'
                        ? 'shrink-0 text-success'
                        : item.state === 'error'
                          ? 'shrink-0 text-danger'
                          : 'shrink-0 text-tertiary'
                    }
                    aria-hidden
                  />
                  <span className="min-w-0 flex-1 truncate text-xs font-medium" title={item.name}>
                    {item.name}
                  </span>
                  {canReveal && (
                    <button
                      type="button"
                      className="shrink-0 rounded p-1 text-tertiary transition-colors hover:bg-muted hover:text-foreground"
                      title={t('transfer.reveal')}
                      aria-label={t('transfer.reveal')}
                      onClick={() => {
                        if (item.savedPath) void window.kettu.shell.showItem(item.savedPath)
                      }}
                    >
                      <HugeiconsIcon
                        icon={FolderOpenIcon}
                        size={13}
                        strokeWidth={1.9}
                        aria-hidden
                      />
                    </button>
                  )}
                  {item.state === 'running' ? (
                    <button
                      type="button"
                      className="shrink-0 rounded p-1 text-tertiary transition-colors hover:bg-muted hover:text-foreground"
                      title={t('transfer.cancel')}
                      aria-label={t('transfer.cancel')}
                      onClick={() => void cancelTransfer(item.id)}
                    >
                      <HugeiconsIcon icon={Cancel01Icon} size={13} strokeWidth={1.9} aria-hidden />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="shrink-0 rounded p-1 text-tertiary transition-colors hover:bg-muted hover:text-foreground"
                      title={t('transfer.dismiss')}
                      aria-label={t('transfer.dismiss')}
                      onClick={() => dismissTransfer(item.id)}
                    >
                      <HugeiconsIcon icon={Cancel01Icon} size={13} strokeWidth={1.9} aria-hidden />
                    </button>
                  )}
                </div>
                {item.state === 'running' && (
                  <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                    {pct !== null ? (
                      <div
                        className="h-full rounded-full bg-primary transition-[width] duration-(--duration-fast)"
                        style={{ width: `${pct}%` }}
                      />
                    ) : (
                      <div className="h-full w-1/3 animate-pulse rounded-full bg-primary" />
                    )}
                  </div>
                )}
                <div className="flex items-center justify-between gap-2 text-caption text-tertiary tabular">
                  <span className={item.state === 'error' ? 'truncate text-danger' : 'truncate'}>
                    {progressSummary(item, t)}
                  </span>
                  {item.state === 'running' && pct !== null && (
                    <span className="shrink-0">{pct}%</span>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </aside>
  )
}
