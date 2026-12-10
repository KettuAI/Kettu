// Settings > Advanced: lossless host storage scanner and one-click safe cleanup.
// Strictly cleans regenerable data (rotated logs, caches, stale updates, search.db rebuild);
// threads.db conversation history is read-only and clearly marked as protected.

import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  CLEANABLE_STORAGE_CATEGORIES,
  type CleanableStorageCategoryId,
  type StorageCategoryStats,
  type StorageCleanResult,
  type StorageScanResult,
} from '@shared/storage-cleanup'
import { Icon } from '@renderer/components/affect/app-shell'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { toast } from '@renderer/components/ui/toast'
import { storageBytes } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, Pill, SetButton, Skel } from './controls'
import { Group, GroupNote, Notice, RowFrame, RowText } from './rows'

const CLEANABLE_ORDER: readonly CleanableStorageCategoryId[] = CLEANABLE_STORAGE_CATEGORIES

function defaultSelectionFor(scan: StorageScanResult): Set<CleanableStorageCategoryId> {
  const next = new Set<CleanableStorageCategoryId>()
  for (const category of scan.categories) {
    if (category.cleanable && category.bytes > 0) {
      next.add(category.id as CleanableStorageCategoryId)
    }
  }
  return next
}

function categoryMetaText(
  category: StorageCategoryStats,
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
): string {
  if (category.bytes === 0 && category.fileCount === 0) {
    return t('advanced.storage.emptyCategory')
  }
  if (category.id === 'searchIndex' && (category.obsoleteFileCount ?? 0) > 0) {
    return t('advanced.storage.filesWithObsolete', {
      count: category.fileCount,
      obsolete: category.obsoleteFileCount,
    })
  }
  return t('advanced.storage.files', { count: category.fileCount })
}

/** Storage group inside Settings > Advanced, scoped to the active host via `useHostScope`. */
export function StorageGroup() {
  const scope = useHostScope()
  return <StorageGroupBody key={scope.hostId ?? 'local'} />
}

function StorageGroupBody() {
  const { t } = useTranslation(['settings', 'common'])
  const scope = useHostScope()
  const [scan, setScan] = useState<StorageScanResult | null>(null)
  const [scanning, setScanning] = useState(true)
  const [cleaning, setCleaning] = useState(false)
  const [scanError, setScanError] = useState<string | null>(null)
  const [cleanError, setCleanError] = useState<string | null>(null)
  const [lastClean, setLastClean] = useState<StorageCleanResult | null>(null)
  const [selected, setSelected] = useState<Set<CleanableStorageCategoryId>>(() => new Set())
  const seqRef = useRef(0)

  const runScan = useCallback(async () => {
    const seq = ++seqRef.current
    setScanning(true)
    setScanError(null)
    try {
      const result = await scope.api.storage.scan()
      if (seqRef.current !== seq) return
      setScan(result)
      setSelected(defaultSelectionFor(result))
    } catch (error) {
      if (seqRef.current !== seq) return
      setScanError(errorMessage(error))
    } finally {
      if (seqRef.current === seq) setScanning(false)
    }
  }, [scope])

  // Initial scan on mount (remounts cleanly via key when scope.hostId changes).
  useEffect(() => {
    const seq = ++seqRef.current
    let cancelled = false
    void scope.api.storage.scan().then(
      (result) => {
        if (cancelled || seqRef.current !== seq) return
        setScan(result)
        setSelected(defaultSelectionFor(result))
        setScanning(false)
      },
      (error: unknown) => {
        if (cancelled || seqRef.current !== seq) return
        setScanError(errorMessage(error))
        setScanning(false)
      },
    )
    return () => {
      cancelled = true
    }
  }, [scope])

  const cleanableCategories =
    scan?.categories.filter(
      (item): item is StorageCategoryStats & { id: CleanableStorageCategoryId } =>
        item.cleanable && !item.protected,
    ) ?? []
  const threadsCategory = scan?.categories.find((item) => item.id === 'threads') ?? null

  const selectableIds = cleanableCategories
    .filter((item) => item.bytes > 0 || item.fileCount > 0)
    .map((item) => item.id)
  const selectedIds = CLEANABLE_ORDER.filter((id) => selected.has(id) && selectableIds.includes(id))
  const selectedBytes = cleanableCategories
    .filter((item) => selectedIds.includes(item.id))
    .reduce((sum, item) => sum + item.bytes, 0)
  const allSelected = selectableIds.length > 0 && selectedIds.length === selectableIds.length

  const toggleCategory = (id: CleanableStorageCategoryId, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const toggleAll = () => {
    if (allSelected) setSelected(new Set())
    else setSelected(new Set(selectableIds))
  }

  const runClean = async () => {
    if (selectedIds.length === 0 || cleaning || scanning) return
    const seq = ++seqRef.current
    setCleaning(true)
    setCleanError(null)
    try {
      const result = await scope.api.storage.clean(selectedIds)
      if (seqRef.current !== seq) return
      setScan(result.scan)
      setLastClean(result)
      const succeeded = new Set(result.items.filter((item) => item.ok).map((item) => item.id))
      setSelected((prev) => {
        const next = new Set<CleanableStorageCategoryId>()
        for (const id of prev) {
          if (!succeeded.has(id)) next.add(id)
        }
        return next
      })
      const failed = result.items.filter((item) => !item.ok)
      if (failed.length > 0) {
        const detail = failed.map((item) => item.error ?? item.id).join('; ')
        setCleanError(t('advanced.storage.partialFailure', { detail }))
      }
      if (result.freedBytes > 0) {
        toast(
          t('advanced.storage.cleanedToast', {
            size: storageBytes(result.freedBytes),
          }),
        )
      } else if (failed.length === 0) {
        toast(t('advanced.storage.cleanedNoBytesToast'))
      }
    } catch (error) {
      if (seqRef.current !== seq) return
      setCleanError(errorMessage(error))
    } finally {
      if (seqRef.current === seq) setCleaning(false)
    }
  }

  const summaryDescription = (() => {
    if (!scan) return t('advanced.storage.description')
    if (lastClean) {
      return lastClean.freedBytes > 0
        ? t('advanced.storage.lastCleaned', {
            freed: storageBytes(lastClean.freedBytes),
            total: storageBytes(scan.totalBytes),
          })
        : t('advanced.storage.lastCleanedZero', {
            total: storageBytes(scan.totalBytes),
          })
    }
    return t('advanced.storage.summary', {
      total: storageBytes(scan.totalBytes),
      cleanable: storageBytes(scan.cleanableBytes),
      protected: storageBytes(scan.protectedBytes),
    })
  })()

  return (
    <Group
      label={t('advanced.groups.storage')}
      actions={
        <SetButton
          variant="ghost"
          size="sm"
          loading={scanning && scan !== null}
          disabled={cleaning || scanning}
          icon={<Icon icon={RefreshIcon} size={14} />}
          onClick={() => void runScan()}
        >
          {t('advanced.storage.rescan')}
        </SetButton>
      }
      note={<GroupNote>{t('advanced.storage.safetyNote')}</GroupNote>}
    >
      {scan === null && scanning && (
        <>
          <RowFrame
            id="storage"
            text={<RowText name={t('advanced.storage.name')} description={<Skel width={240} />} />}
          >
            <Skel width={96} shape="field" />
          </RowFrame>
          {[0, 1, 2, 3].map((idx) => (
            <RowFrame
              key={idx}
              text={<RowText name={<Skel width={150} />} description={<Skel width={220} />} />}
            >
              <Skel width={64} />
            </RowFrame>
          ))}
        </>
      )}

      {scan === null && !scanning && scanError && (
        <div data-setting-row="storage" className="k-row">
          <Notice
            variant="error"
            className="k-notice--row"
            title={t('advanced.storage.scanFailed')}
            action={
              <SetButton
                icon={<Icon icon={RefreshIcon} size={14} />}
                onClick={() => void runScan()}
              >
                {t('common:actions.retry')}
              </SetButton>
            }
          >
            <span className="k-mono" data-selectable="">
              {scanError}
            </span>
          </Notice>
        </div>
      )}

      {scan !== null && (
        <>
          <RowFrame
            id="storage"
            text={<RowText name={t('advanced.storage.name')} description={summaryDescription} />}
          >
            <ControlError error={cleanError ?? scanError} />
            {selectableIds.length > 0 && (
              <SetButton
                variant="ghost"
                size="sm"
                disabled={cleaning || scanning}
                onClick={toggleAll}
              >
                {t(allSelected ? 'advanced.storage.clearSelection' : 'advanced.storage.selectAll')}
              </SetButton>
            )}
            <SetButton
              variant="primary"
              loading={cleaning}
              disabled={cleaning || scanning || selectedIds.length === 0}
              onClick={() => void runClean()}
            >
              {cleaning
                ? t('advanced.storage.cleaning')
                : selectedIds.length > 0
                  ? t('advanced.storage.cleanSelected', {
                      size: storageBytes(selectedBytes),
                    })
                  : t('advanced.storage.cleanButton')}
            </SetButton>
          </RowFrame>

          {cleanableCategories.map((category) => {
            const hasContent = category.bytes > 0 || category.fileCount > 0
            const checked = hasContent && selected.has(category.id)
            const name = t(`advanced.storage.categories.${category.id}.name`)
            const description = t(`advanced.storage.categories.${category.id}.description`)
            return (
              <RowFrame
                key={category.id}
                text={
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
                    <Checkbox
                      checked={checked}
                      disabled={cleaning || scanning || !hasContent}
                      aria-label={name}
                      onCheckedChange={(next) => toggleCategory(category.id, next)}
                    />
                    <RowText name={name} description={description} />
                  </label>
                }
              >
                {category.rebuilds && hasContent && (
                  <Pill tone="neutral">{t('advanced.storage.rebuildsBadge')}</Pill>
                )}
                <span className="k-muted">{categoryMetaText(category, t)}</span>
                <span className="k-value k-num">{storageBytes(category.bytes)}</span>
              </RowFrame>
            )
          })}

          {threadsCategory && (
            <RowFrame
              text={
                <RowText
                  name={t('advanced.storage.categories.threads.name')}
                  description={t('advanced.storage.categories.threads.description')}
                />
              }
            >
              <Pill tone="neutral">{t('advanced.storage.protectedBadge')}</Pill>
              <span className="k-value k-num">{storageBytes(threadsCategory.bytes)}</span>
            </RowFrame>
          )}
        </>
      )}
    </Group>
  )
}
