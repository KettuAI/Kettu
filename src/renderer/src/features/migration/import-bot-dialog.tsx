// Unified Import Bot dialog (#6809): 790 x 612 two-column modal supporting detected external
// Bots (via #3451's on-demand SHA-256 verified migrator), Kettu `.zip` exports, and standard
// `ROLE.md` / `SOUL.md` folders. Zero third-party parsers inside Kettu, zero silent project grants,
// all routines paused by default, never overwrites existing Bots or imports credentials.

import './import-bot-dialog.css'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  Cancel01Icon,
  FileZipIcon,
  FolderOpenIcon,
  InboxDownloadIcon,
  SecurityCheckIcon,
  Shield01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  MIGRATION_MAX_WORKSPACE_FILES,
  type DetectedSource,
  type MigrationPlanPreview,
} from '@shared/migration-contract'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose, DialogDescription, DialogTitle } from '@renderer/components/ui/dialog'
import { RingSpinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { SetButton } from '@renderer/features/settings/controls'
import { Notice } from '@renderer/features/settings/rows'
import { SettingsDialogContent } from '@renderer/features/settings/settings-dialog'
import { SETTINGS_CORE_STYLES } from '@renderer/features/settings/settings-styles'
import { storageBytes } from '@renderer/lib/format'
import { glideRef } from '@renderer/lib/row-glide'
import { botKey, errorMessage, hostAt } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { usePersistentStyles } from '@renderer/lib/persistent-styles'
import { useBotsStore } from '@renderer/stores/bots'
import { scopeOfHost } from '@renderer/stores/host-scope'
import { useResolveHostLabel } from '@renderer/stores/hosts'
import {
  closeImportBotDialog,
  useImportBotStore,
  type InitialOfflineBotPackage,
} from '@renderer/stores/import-bot'
import { migrationHostKey, useMigrationStore } from '@renderer/stores/migration'
import { activeProjects, useProjectsStore } from '@renderer/stores/projects'
import { openBot } from '@renderer/stores/view'
import {
  buildProjectGrantsFromChoices,
  byteLengthUtf8,
  formatCompactSourcePath,
  formatProposedIdentity,
  originDisplayName,
  originLabelKey,
  pathBasename,
  resolveBotOrigin,
  resolvePreviewBotAvatar,
  secretMemoryLabels,
  skippedItemsForBot,
  skippedWorkspaceFileLabels,
  type BotAccessChoice,
  type ImportBotCandidate,
} from './import-bot-model'
import { useMigrationAvailability } from './use-migration-availability'

const NO_DETECTED_SOURCES: DetectedSource[] = []
const MAX_APPLY_WARNING_ITEMS = 8

interface ImportWarningEntry {
  label: string
  detail: string
}

interface ImportPartialOutcome {
  botName: string
  entries: ImportWarningEntry[]
}

const attachRailGlide = glideRef({
  // The gap between two Bots keeps the fill; the headings and package cards hide it.
  resolve: (target) =>
    target.closest('.k-bi-bot-row') ?? (target.closest('.k-bi-source-list') ? undefined : null),
  ownsFill: (row) => row.matches('[data-active]'),
})

function newScanId(prefix = 'botimp'): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** Global host mounted once in App when the Unified Import Bot dialog is opened. */
export function ImportBotDialogHost() {
  const open = useImportBotStore((s) => s.open)
  const hostId = useImportBotStore((s) => s.hostId)
  const initialOffline = useImportBotStore((s) => s.initialOffline)

  if (!open) return null
  return (
    <ImportBotDialog
      key={`${hostId ?? 'local'}:${initialOffline?.targetPath ?? ''}`}
      open={open}
      hostId={hostId}
      initialOffline={initialOffline}
      onClose={closeImportBotDialog}
    />
  )
}

export interface ImportBotDialogProps {
  open: boolean
  hostId: string | null
  initialOffline?: InitialOfflineBotPackage | null
  onClose: () => void
  /** Optional preloaded detected preview (used by smoke/GUI checks to bypass live scanning). */
  initialDetectedPreview?: MigrationPlanPreview | null
  /** Optional override for detected scan state. */
  disableAutoScan?: boolean
}

export function ImportBotDialog({
  open,
  hostId,
  initialOffline = null,
  onClose,
  initialDetectedPreview = null,
  disableAutoScan = false,
}: ImportBotDialogProps) {
  usePersistentStyles(SETTINGS_CORE_STYLES)
  const { t } = useTranslation(['bots', 'common'])
  const hostKey = migrationHostKey(hostId)
  const detectedSources = useMigrationStore(
    (s) => s.byHost[hostKey]?.sources ?? NO_DETECTED_SOURCES,
  )
  const botsById = useBotsStore((s) => s.byId)
  const botsHomes = useBotsStore((s) => s.homes)
  const allProjects = useProjectsStore((s) => s.projects)
  const resolveHostLabel = useResolveHostLabel()

  const projects = useMemo(
    () =>
      activeProjects(allProjects)
        .filter((project) => hostOfPath(project.path) === hostId)
        .map((project) => ({
          path: project.path,
          hostPath: hostPath(project.path),
          name: project.name,
        })),
    [allProjects, hostId],
  )

  const existingBots = useMemo(() => {
    return Object.values(botsById)
      .filter((bot) => (botsHomes[bot.id] ?? null) === hostId)
      .map((bot) => ({ name: bot.name, handle: bot.handle }))
  }, [botsById, botsHomes, hostId])

  const [detectedPreview, setDetectedPreview] = useState<MigrationPlanPreview | null>(
    initialDetectedPreview,
  )
  const [scanError, setScanError] = useState<{ attempt: number; message: string } | null>(null)
  const [scanAttempt, setScanAttempt] = useState(0)
  const [resolvedAttempt, setResolvedAttempt] = useState<number | null>(null)

  const [zipPackage, setZipPackage] = useState<{
    targetPath: string
    preview: MigrationPlanPreview
  } | null>(() =>
    initialOffline && initialOffline.targetPath.toLowerCase().endsWith('.zip')
      ? initialOffline
      : null,
  )
  const [folderPackage, setFolderPackage] = useState<{
    targetPath: string
    preview: MigrationPlanPreview
  } | null>(() =>
    initialOffline && !initialOffline.targetPath.toLowerCase().endsWith('.zip')
      ? initialOffline
      : null,
  )

  const [pickingKind, setPickingKind] = useState<'zip' | 'folder' | null>(null)
  const [offlineError, setOfflineError] = useState<string | null>(null)
  const [selectedKey, setSelectedKey] = useState<string | null>(() => {
    if (initialOffline) {
      return initialOffline.targetPath.toLowerCase().endsWith('.zip')
        ? 'offline:zip'
        : 'offline:folder'
    }
    if (initialDetectedPreview && initialDetectedPreview.plan.bots.length > 0) {
      return `detected:${initialDetectedPreview.plan.bots[0]!.id}`
    }
    return null
  })

  // Group 2 project access defaults strictly to "No access" (never silently inherited).
  const [accessByPath, setAccessByPath] = useState<Record<string, BotAccessChoice>>({})
  const [importing, setImporting] = useState(false)
  const [importError, setImportError] = useState<string | null>(null)
  const [importOutcome, setImportOutcome] = useState<ImportPartialOutcome | null>(null)
  const activeScanRef = useRef<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (activeScanRef.current) {
        const toCancel = activeScanRef.current
        activeScanRef.current = null
        void hostAt(hostId, 'migration.cancelScan', { scanId: toCancel }).catch(() => {})
      }
    }
  }, [hostId])

  const availability = useMigrationAvailability(hostId, open && !disableAutoScan)

  const orcaDetected = useMemo(
    () => detectedSources.some((s) => s.source === 'orca' && s.detected),
    [detectedSources],
  )

  const shouldAutoScan =
    open &&
    !disableAutoScan &&
    orcaDetected &&
    availability === 'available' &&
    !initialDetectedPreview
  const activeScanError = scanError?.attempt === scanAttempt ? scanError.message : null
  const scanLoading = shouldAutoScan && resolvedAttempt !== scanAttempt && activeScanError === null

  // Run the on-demand verified migrator scan for detected Orca bots when the user opens this dialog.
  useEffect(() => {
    if (!shouldAutoScan) return
    const attempt = scanAttempt
    const scanId = newScanId('orca-bots')
    activeScanRef.current = scanId
    void hostAt(hostId, 'migration.scan', { scanId, source: 'orca' }).then(
      (result) => {
        if (!mountedRef.current || activeScanRef.current !== scanId) return
        activeScanRef.current = null
        setDetectedPreview(result)
        setResolvedAttempt(attempt)
        setSelectedKey((prev) =>
          prev === null && result.plan.bots.length > 0
            ? `detected:${result.plan.bots[0]!.id}`
            : prev,
        )
      },
      (error: unknown) => {
        if (!mountedRef.current || activeScanRef.current !== scanId) return
        activeScanRef.current = null
        setScanError({ attempt, message: errorMessage(error) })
      },
    )
    return () => {
      if (activeScanRef.current === scanId) {
        activeScanRef.current = null
        void hostAt(hostId, 'migration.cancelScan', { scanId }).catch(() => {})
      }
    }
  }, [hostId, scanAttempt, shouldAutoScan])

  const detectedCandidates = useMemo<ImportBotCandidate[]>(() => {
    if (!detectedPreview) return []
    return detectedPreview.plan.bots.map((bot) => ({
      key: `detected:${bot.id}`,
      kind: 'detected',
      origin: resolveBotOrigin(bot, detectedPreview.plan),
      bot,
      plan: detectedPreview.plan,
      packageLabel: pathBasename(bot.sourcePath),
    }))
  }, [detectedPreview])

  const zipCandidate = useMemo<ImportBotCandidate | null>(() => {
    if (!zipPackage || zipPackage.preview.plan.bots.length === 0) return null
    const bot = zipPackage.preview.plan.bots[0]!
    return {
      key: 'offline:zip',
      kind: 'zip',
      origin: 'kettu-zip',
      bot,
      plan: zipPackage.preview.plan,
      offlineHandle: zipPackage.preview.offlineHandle,
      packageLabel: pathBasename(zipPackage.targetPath),
      archiveSizeBytes: bot.archiveSizeBytes,
    }
  }, [zipPackage])

  const folderCandidate = useMemo<ImportBotCandidate | null>(() => {
    if (!folderPackage || folderPackage.preview.plan.bots.length === 0) return null
    const bot = folderPackage.preview.plan.bots[0]!
    return {
      key: 'offline:folder',
      kind: 'folder',
      origin: 'folder',
      bot,
      plan: folderPackage.preview.plan,
      offlineHandle: folderPackage.preview.offlineHandle,
      packageLabel: pathBasename(folderPackage.targetPath),
    }
  }, [folderPackage])

  const activeCandidate = useMemo<ImportBotCandidate | null>(() => {
    if (selectedKey === 'offline:zip' && zipCandidate) return zipCandidate
    if (selectedKey === 'offline:folder' && folderCandidate) return folderCandidate
    if (selectedKey) {
      const match = detectedCandidates.find((c) => c.key === selectedKey)
      if (match) return match
    }
    return zipCandidate ?? folderCandidate ?? detectedCandidates[0] ?? null
  }, [detectedCandidates, folderCandidate, selectedKey, zipCandidate])

  const selectCandidate = useCallback((key: string) => {
    setSelectedKey(key)
    setAccessByPath({})
    setImportError(null)
    setImportOutcome(null)
    setOfflineError(null)
  }, [])

  const pickOfflinePackage = useCallback(
    async (kind: 'zip' | 'folder') => {
      if (pickingKind || importing) return
      setPickingKind(kind)
      setOfflineError(null)
      setImportError(null)
      setImportOutcome(null)
      try {
        const mode = kind === 'zip' ? 'file' : 'folder'
        const targetPath = await scopeOfHost(hostId).api.dialogs.chooseMigrationPackage(mode)
        if (!targetPath) return
        const preview = await hostAt(hostId, 'migration.inspectOffline', {
          scanId: newScanId(kind),
          targetPath,
        })
        if (preview.plan.bots.length === 0) {
          setOfflineError(t('bots:importDialog.noBotFound'))
          return
        }
        if (kind === 'zip') {
          setZipPackage({ targetPath, preview })
          selectCandidate('offline:zip')
        } else {
          setFolderPackage({ targetPath, preview })
          selectCandidate('offline:folder')
        }
      } catch (error) {
        setOfflineError(errorMessage(error))
      } finally {
        if (mountedRef.current) setPickingKind(null)
      }
    },
    [hostId, importing, pickingKind, selectCandidate, t],
  )

  const proposedIdentity = useMemo(() => {
    if (!activeCandidate) return null
    return formatProposedIdentity(activeCandidate.bot, existingBots)
  }, [activeCandidate, existingBots])

  const activeSkipped = useMemo(() => {
    if (!activeCandidate) return []
    return skippedItemsForBot(activeCandidate.plan, activeCandidate.bot)
  }, [activeCandidate])

  const secretFiles = useMemo(() => secretMemoryLabels(activeSkipped), [activeSkipped])

  const skippedWorkspaceFiles = useMemo(
    () => skippedWorkspaceFileLabels(activeSkipped),
    [activeSkipped],
  )

  const workspaceTotalCount = activeCandidate?.bot.workspaceFileCount ?? 0
  const workspaceOverLimit = workspaceTotalCount > MIGRATION_MAX_WORKSPACE_FILES
  const workspaceSkippedCount = Math.max(
    skippedWorkspaceFiles.length,
    Math.max(0, workspaceTotalCount - MIGRATION_MAX_WORKSPACE_FILES),
  )

  const hasCredentialSkips = useMemo(
    () => activeSkipped.some((item) => item.category === 'credential'),
    [activeSkipped],
  )

  const hasTraversalRejections = useMemo(
    () =>
      (activeCandidate?.bot.zipTraversalRejectedCount ?? 0) > 0 ||
      activeSkipped.some((item) => item.category === 'symlink-escape'),
    [activeCandidate, activeSkipped],
  )

  const handleConfirm = useCallback(async () => {
    if (!activeCandidate || !proposedIdentity || importing) return
    setImporting(true)
    setImportError(null)
    setImportOutcome(null)
    try {
      const hostName = hostId === null ? undefined : resolveHostLabel(hostId)
      const grants = buildProjectGrantsFromChoices(projects, accessByPath, hostName)
      const avatar = resolvePreviewBotAvatar(activeCandidate.bot)
      const result = await hostAt(hostId, 'migration.apply', {
        plan: activeCandidate.plan,
        ...(activeCandidate.offlineHandle ? { offlineHandle: activeCandidate.offlineHandle } : {}),
        options: {
          importProjects: false,
          importSessions: false,
          importBots: true,
          importRepoInitScripts: false,
          clearCacheAfter: true,
          botOverrides: [
            {
              botId: activeCandidate.bot.id,
              name: proposedIdentity.name,
              handle: proposedIdentity.handle,
              avatar,
              grants,
            },
          ],
        },
      })
      if (result.botsCreated === 0) {
        setImportError(result.errors[0] ?? t('bots:importDialog.importFailed'))
        return
      }
      await useBotsStore.getState().load(hostId)
      if (result.createdBotIds?.[0]) {
        openBot(botKey(hostId, result.createdBotIds[0]))
      }
      const outcomeEntries: ImportWarningEntry[] = [
        ...result.skippedItems.map((item) => ({
          label: item.label || item.path || '',
          detail: item.reason,
        })),
        ...result.warnings.map((warning) => ({
          label: warning.label || warning.path || warning.code,
          detail: warning.message,
        })),
      ]
      if (outcomeEntries.length > 0) {
        if (mountedRef.current) {
          setImportOutcome({ botName: proposedIdentity.name, entries: outcomeEntries })
        }
        return
      }
      toast(t('bots:importDialog.importedToast', { name: proposedIdentity.name }))
      onClose()
    } catch (error) {
      if (mountedRef.current) setImportError(errorMessage(error))
    } finally {
      if (mountedRef.current) setImporting(false)
    }
  }, [
    accessByPath,
    activeCandidate,
    hostId,
    importing,
    onClose,
    projects,
    proposedIdentity,
    resolveHostLabel,
    t,
  ])

  const showDetectedGroup = orcaDetected || detectedCandidates.length > 0 || scanLoading

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !importing) onClose()
      }}
    >
      <SettingsDialogContent className="k-bot-import-dialog" data-testid="import-bot-dialog">
        <div className="k-bi-head">
          <div className="k-bi-head__top">
            <DialogTitle className="k-bi-head__title">{t('bots:importDialog.title')}</DialogTitle>
            <DialogClose
              render={
                <button
                  type="button"
                  className="ui-as-icon-btn"
                  aria-label={t('common:actions.close')}
                  disabled={importing}
                />
              }
            >
              <Icon icon={Cancel01Icon} size={16} />
            </DialogClose>
          </div>
          <DialogDescription className="k-bi-head__subtitle">
            {t('bots:importDialog.subtitle')}
          </DialogDescription>
        </div>

        <div className="k-bi-body">
          {/* Left source rail */}
          <aside
            ref={attachRailGlide}
            className="k-bi-rail"
            aria-label={t('bots:importDialog.sourcesAria')}
          >
            {showDetectedGroup && (
              <div className="k-bi-rail__group">
                <div className="k-bi-rail__label">
                  <span>{t('bots:importDialog.detectedHeading')}</span>
                  {availability === 'available' && (
                    <span className="k-bi-rail__label-meta">
                      {t('bots:importDialog.onDemandTag')}
                    </span>
                  )}
                </div>

                {availability === 'unavailable' && detectedCandidates.length === 0 && (
                  <div className="k-bi-rail__status">
                    <span>{t('bots:importDialog.orcaUnavailable')}</span>
                  </div>
                )}

                {scanLoading && (
                  <div className="k-bi-rail__status">
                    <RingSpinner />
                    <span>{t('bots:importDialog.scanningDetected')}</span>
                  </div>
                )}

                {!scanLoading && activeScanError && (
                  <div className="k-bi-rail__status">
                    <div className="k-bi-rail__status-col">
                      <span>{t('bots:importDialog.scanUnavailable')}</span>
                      <span>{activeScanError}</span>
                      <button
                        type="button"
                        className="k-bi-rail__retry"
                        onClick={() => setScanAttempt((n) => n + 1)}
                      >
                        {t('common:actions.retry')}
                      </button>
                    </div>
                  </div>
                )}

                {detectedCandidates.length > 0 && (
                  <div className="k-bi-source-list" role="listbox">
                    {detectedCandidates.map((item) => {
                      const active = activeCandidate?.key === item.key
                      const hasSoul =
                        (item.bot.roleSource ?? 'SOUL.md') === 'SOUL.md' ||
                        item.bot.roleMarkdown.trim().length > 0
                      const metaParts: string[] = []
                      if (hasSoul) {
                        metaParts.push(item.bot.roleSource === 'ROLE.md' ? 'ROLE' : 'SOUL')
                      }
                      if (item.bot.memories.length > 0) {
                        metaParts.push(
                          t('bots:importDialog.metaMemories', { count: item.bot.memories.length }),
                        )
                      }
                      if (item.bot.routines.length > 0) {
                        metaParts.push(
                          t('bots:importDialog.metaSchedules', {
                            count: item.bot.routines.length,
                          }),
                        )
                      }
                      return (
                        <button
                          key={item.key}
                          type="button"
                          role="option"
                          aria-selected={active}
                          data-active={active || undefined}
                          className="k-bi-bot-row"
                          onClick={() => selectCandidate(item.key)}
                        >
                          <BotAvatar
                            avatar={resolvePreviewBotAvatar(item.bot)}
                            name={item.bot.name}
                            size={32}
                            surface="sidebar"
                          />
                          <span className="k-bi-bot-row__text">
                            <span className="k-bi-bot-row__name">{item.bot.name}</span>
                            <span className="k-bi-bot-row__meta">
                              {metaParts.join(' · ') || item.bot.handle}
                            </span>
                          </span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )}

            <div className="k-bi-rail__group">
              <div className="k-bi-rail__label">
                <span>{t('bots:importDialog.offlineHeading')}</span>
              </div>

              <button
                type="button"
                className="k-bi-pkg-card"
                data-active={activeCandidate?.kind === 'zip' || undefined}
                disabled={pickingKind !== null || importing}
                onClick={() => void pickOfflinePackage('zip')}
              >
                <span className="k-bi-pkg-card__icon" aria-hidden>
                  <Icon icon={FileZipIcon} size={16} />
                </span>
                <span className="k-bi-pkg-card__text">
                  <span className="k-bi-pkg-card__title">
                    {zipCandidate ? zipCandidate.packageLabel : t('bots:importDialog.zipCardTitle')}
                  </span>
                  <span className="k-bi-pkg-card__sub">
                    {zipCandidate
                      ? zipCandidate.archiveSizeBytes
                        ? t('bots:importDialog.zipCardVerified', {
                            size: storageBytes(zipCandidate.archiveSizeBytes),
                          })
                        : t('bots:importDialog.zipCardVerifiedShort')
                      : t('bots:importDialog.zipCardSub')}
                  </span>
                </span>
              </button>

              <button
                type="button"
                className="k-bi-pkg-card"
                data-active={activeCandidate?.kind === 'folder' || undefined}
                disabled={pickingKind !== null || importing}
                onClick={() => void pickOfflinePackage('folder')}
              >
                <span className="k-bi-pkg-card__icon" aria-hidden>
                  <Icon icon={FolderOpenIcon} size={16} />
                </span>
                <span className="k-bi-pkg-card__text">
                  <span className="k-bi-pkg-card__title">
                    {folderCandidate
                      ? folderCandidate.packageLabel
                      : t('bots:importDialog.folderCardTitle')}
                  </span>
                  <span className="k-bi-pkg-card__sub">{t('bots:importDialog.folderCardSub')}</span>
                </span>
              </button>
            </div>
          </aside>

          {/* Right 3-group review pane */}
          <main className="k-bi-review">
            {offlineError && (
              <Notice variant="error" title={t('bots:importDialog.invalidPackageTitle')}>
                {offlineError}
              </Notice>
            )}

            {importOutcome ? (
              <Notice
                variant="warning"
                title={t('bots:importDialog.importedWithWarningsTitle', {
                  name: importOutcome.botName,
                })}
                more={
                  <ul className="k-bi-outcome-list" data-testid="import-bot-warnings">
                    {importOutcome.entries.slice(0, MAX_APPLY_WARNING_ITEMS).map((entry, idx) => (
                      <li key={idx} className="k-bi-outcome-item">
                        {entry.label && (
                          <strong className="k-bi-outcome-item__label">{entry.label}</strong>
                        )}
                        <span className="k-bi-outcome-item__detail">{entry.detail}</span>
                      </li>
                    ))}
                    {importOutcome.entries.length > MAX_APPLY_WARNING_ITEMS && (
                      <li className="k-bi-outcome-item k-bi-outcome-item--more">
                        {t('bots:importDialog.importedWithWarningsMore', {
                          count: importOutcome.entries.length - MAX_APPLY_WARNING_ITEMS,
                        })}
                      </li>
                    )}
                  </ul>
                }
              >
                {t('bots:importDialog.importedWithWarningsSummary', {
                  count: importOutcome.entries.length,
                })}
              </Notice>
            ) : !activeCandidate || !proposedIdentity ? (
              <div className="k-bi-empty">
                <span className="k-bi-empty__icon" aria-hidden>
                  <Icon icon={InboxDownloadIcon} size={20} />
                </span>
                <p className="k-bi-empty__title">{t('bots:importDialog.emptyTitle')}</p>
                <p className="k-bi-empty__desc">{t('bots:importDialog.emptyDescription')}</p>
              </div>
            ) : (
              <>
                {/* Identity header */}
                <div className="k-bi-ident">
                  <BotAvatar
                    avatar={resolvePreviewBotAvatar(activeCandidate.bot)}
                    name={proposedIdentity.name}
                    size={42}
                    surface="app"
                  />
                  <div className="k-bi-ident__text">
                    <div className="k-bi-ident__row">
                      <h3 className="k-bi-ident__name">{proposedIdentity.name}</h3>
                      <span className="k-bi-ident__handle">{`@${proposedIdentity.handle}`}</span>
                      <span className="k-bi-origin-pill">
                        {t(originLabelKey(activeCandidate.origin), { ns: 'bots' })}
                      </span>
                    </div>
                    {proposedIdentity.collided ? (
                      <p className="k-bi-ident__desc" data-collision="true">
                        {t('bots:importDialog.collisionNotice', {
                          existing: proposedIdentity.existingName ?? activeCandidate.bot.name,
                        })}
                      </p>
                    ) : (
                      <p className="k-bi-ident__desc">
                        {activeCandidate.bot.description?.trim() ||
                          t('bots:importDialog.defaultDescription', {
                            origin: originDisplayName(activeCandidate.origin),
                          })}
                      </p>
                    )}
                  </div>
                </div>

                {/* Group 1: Will import */}
                <section className="k-bi-section" aria-label={t('bots:importDialog.willImport')}>
                  <div className="k-bi-section__head">
                    <span className="k-bi-section__title">{t('bots:importDialog.willImport')}</span>
                    <span className="k-bi-section__meta">
                      {activeCandidate.origin === 'kettu-zip' && activeCandidate.archiveSizeBytes
                        ? `${activeCandidate.packageLabel} · ${storageBytes(activeCandidate.archiveSizeBytes)}`
                        : formatCompactSourcePath(
                            activeCandidate.bot.sourcePath,
                            activeCandidate.origin,
                          )}
                    </span>
                  </div>
                  <div className="k-bi-card">
                    <div className="k-bi-kv-row">
                      <span className="k-bi-kv-row__key">
                        {activeCandidate.bot.avatar
                          ? t('bots:importDialog.rowRoleAndLook')
                          : t('bots:importDialog.rowRole')}
                      </span>
                      <span className="k-bi-kv-row__val">
                        <span className="k-bi-kv-row__mono">
                          {activeCandidate.bot.roleSource === 'SOUL.md' ||
                          (!activeCandidate.bot.roleSource &&
                            activeCandidate.origin !== 'kettu-zip')
                            ? `SOUL.md → ROLE.md (${storageBytes(byteLengthUtf8(activeCandidate.bot.roleMarkdown))})`
                            : activeCandidate.bot.roleMarkdown.trim()
                              ? `ROLE.md (${storageBytes(byteLengthUtf8(activeCandidate.bot.roleMarkdown))})`
                              : t('bots:importDialog.none')}
                        </span>
                      </span>
                    </div>

                    <div className="k-bi-kv-row">
                      <span className="k-bi-kv-row__key">{t('bots:importDialog.rowMemories')}</span>
                      <span className="k-bi-kv-row__val">
                        <MemoriesSummary bot={activeCandidate.bot} />
                      </span>
                    </div>

                    <div className="k-bi-kv-row">
                      <span className="k-bi-kv-row__key">
                        {workspaceTotalCount > 0
                          ? t('bots:importDialog.rowWorkspaceFiles')
                          : t('bots:importDialog.rowSkills')}
                      </span>
                      <span className="k-bi-kv-row__val">
                        {workspaceTotalCount > 0 ? (
                          workspaceOverLimit ? (
                            <span className="k-bi-pill-warn">
                              {t('bots:importDialog.workspaceFilesCapped', {
                                imported: Math.min(
                                  workspaceTotalCount,
                                  MIGRATION_MAX_WORKSPACE_FILES,
                                ),
                                total: workspaceTotalCount,
                              })}
                            </span>
                          ) : (activeCandidate.bot.workspaceMarkdownCount ?? 0) ===
                            workspaceTotalCount ? (
                            t('bots:importDialog.workspaceMarkdownCount', {
                              count: workspaceTotalCount,
                            })
                          ) : (
                            t('bots:importDialog.workspaceFilesCount', {
                              count: workspaceTotalCount,
                            })
                          )
                        ) : activeCandidate.bot.skillRefs.length > 0 ? (
                          t('bots:importDialog.skillHintsCount', {
                            count: activeCandidate.bot.skillRefs.length,
                          })
                        ) : (
                          t('bots:importDialog.none')
                        )}
                      </span>
                    </div>

                    <div className="k-bi-kv-row">
                      <span className="k-bi-kv-row__key">{t('bots:importDialog.rowRoutines')}</span>
                      <span className="k-bi-kv-row__val">
                        {activeCandidate.bot.routines.length > 0 ? (
                          <span className="k-bi-pill-warn">
                            {t('bots:importDialog.routinesPausedBadge', {
                              count: activeCandidate.bot.routines.length,
                            })}
                          </span>
                        ) : (
                          <span>{t('bots:importDialog.none')}</span>
                        )}
                      </span>
                    </div>
                  </div>
                </section>

                {/* Group 2: Project access for this Bot (NO leading checkboxes) */}
                <section className="k-bi-section" aria-label={t('bots:importDialog.projectAccess')}>
                  <div className="k-bi-section__head">
                    <span className="k-bi-section__title">
                      {t('bots:importDialog.projectAccess')}
                    </span>
                    <span className="k-bi-section__meta">
                      {t('bots:importDialog.notInherited')}
                    </span>
                  </div>
                  <div className="k-bi-card">
                    {projects.length === 0 ? (
                      <div className="k-bi-project-empty">
                        {t('bots:importDialog.noProjectsYet')}
                      </div>
                    ) : (
                      projects.map((project) => {
                        const value: BotAccessChoice = accessByPath[project.path] ?? 'none'
                        const label =
                          value === 'read'
                            ? t('bots:importDialog.access.read')
                            : value === 'write'
                              ? t('bots:importDialog.access.write')
                              : t('bots:importDialog.access.none')
                        return (
                          <div
                            key={project.path}
                            className="k-bi-project-row"
                            data-granted={value !== 'none'}
                          >
                            <span className="k-bi-project-row__name" title={project.path}>
                              {project.name}
                            </span>
                            <Dropdown
                              align="end"
                              items={[
                                {
                                  label: t('bots:importDialog.access.read'),
                                  checked: value === 'read',
                                  onSelect: () =>
                                    setAccessByPath((prev) => ({
                                      ...prev,
                                      [project.path]: 'read',
                                    })),
                                },
                                {
                                  label: t('bots:importDialog.access.write'),
                                  checked: value === 'write',
                                  onSelect: () =>
                                    setAccessByPath((prev) => ({
                                      ...prev,
                                      [project.path]: 'write',
                                    })),
                                },
                                {
                                  label: t('bots:importDialog.access.none'),
                                  checked: value === 'none',
                                  divider: true,
                                  onSelect: () =>
                                    setAccessByPath((prev) => ({
                                      ...prev,
                                      [project.path]: 'none',
                                    })),
                                },
                              ]}
                              trigger={({ open: menuOpen, toggle }) => (
                                <button
                                  type="button"
                                  className="k-bi-access-btn"
                                  aria-label={t('bots:importDialog.accessLabel', {
                                    project: project.name,
                                  })}
                                  aria-haspopup="menu"
                                  aria-expanded={menuOpen}
                                  data-muted={value === 'none' || undefined}
                                  onClick={toggle}
                                >
                                  <span>{label}</span>
                                  <Icon icon={ArrowDown01Icon} size={12} />
                                </button>
                              )}
                            />
                          </div>
                        )
                      })
                    )}
                  </div>
                </section>

                {workspaceSkippedCount > 0 && (
                  <Notice variant="warning" title={t('bots:importDialog.workspaceOverflowTitle')}>
                    {workspaceOverLimit
                      ? skippedWorkspaceFiles.length > 3
                        ? t('bots:importDialog.workspaceOverflowBodyMore', {
                            max: MIGRATION_MAX_WORKSPACE_FILES,
                            count: workspaceSkippedCount,
                            files: skippedWorkspaceFiles.slice(0, 3).join(', '),
                            more: workspaceSkippedCount - 3,
                          })
                        : skippedWorkspaceFiles.length > 0
                          ? t('bots:importDialog.workspaceOverflowBody', {
                              max: MIGRATION_MAX_WORKSPACE_FILES,
                              count: workspaceSkippedCount,
                              files: skippedWorkspaceFiles.join(', '),
                            })
                          : t('bots:importDialog.workspaceOverflowUnknown', {
                              max: MIGRATION_MAX_WORKSPACE_FILES,
                              total: workspaceTotalCount,
                              count: workspaceSkippedCount,
                            })
                      : skippedWorkspaceFiles.length > 3
                        ? t('bots:importDialog.workspaceSkippedBodyMore', {
                            count: workspaceSkippedCount,
                            files: skippedWorkspaceFiles.slice(0, 3).join(', '),
                            more: workspaceSkippedCount - 3,
                          })
                        : t('bots:importDialog.workspaceSkippedBody', {
                            count: workspaceSkippedCount,
                            files: skippedWorkspaceFiles.join(', '),
                          })}
                  </Notice>
                )}

                {/* Group 3: Safety note */}
                <div className="k-bi-safety" role="note">
                  <span className="k-bi-safety__icon" aria-hidden>
                    <Icon
                      icon={
                        activeCandidate.origin === 'kettu-zip' ? SecurityCheckIcon : Shield01Icon
                      }
                      size={15}
                    />
                  </span>
                  <SafetySummaryText
                    isZip={activeCandidate.origin === 'kettu-zip'}
                    hasTraversalRejections={hasTraversalRejections}
                    hasCredentialSkips={hasCredentialSkips}
                    secretFiles={secretFiles}
                  />
                </div>

                {importError && (
                  <Notice variant="error" title={t('bots:importDialog.importFailedTitle')}>
                    {importError}
                  </Notice>
                )}
              </>
            )}
          </main>
        </div>

        {/* Footer */}
        <div className="k-bi-foot">
          <span className="k-bi-foot__summary">
            {importOutcome
              ? t('bots:importDialog.footerImportedWithWarnings', { name: importOutcome.botName })
              : proposedIdentity && activeCandidate
                ? activeCandidate.bot.routines.length > 0
                  ? t('bots:importDialog.footerSummaryWithRoutines', {
                      name: proposedIdentity.name,
                    })
                  : t('bots:importDialog.footerSummary', { name: proposedIdentity.name })
                : t('bots:importDialog.footerIdle')}
          </span>
          <div className="k-bi-foot__actions">
            {importOutcome ? (
              <SetButton variant="primary" onClick={onClose} data-testid="import-bot-done">
                {t('common:actions.done')}
              </SetButton>
            ) : (
              <>
                <SetButton variant="secondary" disabled={importing} onClick={onClose}>
                  {t('common:actions.cancel')}
                </SetButton>
                <SetButton
                  variant="primary"
                  loading={importing}
                  disabled={!activeCandidate || !proposedIdentity || importing}
                  onClick={() => void handleConfirm()}
                  data-testid="import-bot-confirm"
                >
                  {t('bots:importDialog.confirmButton')}
                </SetButton>
              </>
            )}
          </div>
        </div>
      </SettingsDialogContent>
    </Dialog>
  )
}

function MemoriesSummary({ bot }: { bot: ImportBotCandidate['bot'] }) {
  const { t } = useTranslation('bots')
  if (bot.memories.length === 0) return <span>{t('importDialog.none')}</span>
  const hasIndex = bot.memories.some((m) => m.filename.toUpperCase() === 'MEMORY.MD')
  const topicCount = hasIndex ? bot.memories.length - 1 : bot.memories.length
  if (hasIndex && topicCount > 0) {
    return <span>{t('importDialog.memoriesWithIndex', { count: topicCount })}</span>
  }
  if (hasIndex) return <span>MEMORY.md</span>
  return <span>{t('importDialog.memoriesCount', { count: topicCount })}</span>
}

function SafetySummaryText({
  isZip,
  hasTraversalRejections,
  hasCredentialSkips,
  secretFiles,
}: {
  isZip: boolean
  hasTraversalRejections: boolean
  hasCredentialSkips: boolean
  secretFiles: string[]
}) {
  const { t } = useTranslation('bots')
  if (isZip) {
    if (secretFiles.length > 0 || hasTraversalRejections || hasCredentialSkips) {
      return (
        <span>
          {t('importDialog.safetyZipFiltered', {
            files: secretFiles.slice(0, 3).join(', ') || t('importDialog.flaggedEntries'),
          })}
        </span>
      )
    }
    return <span>{t('importDialog.safetyZipClean')}</span>
  }
  if (hasCredentialSkips && secretFiles.length > 0) {
    return (
      <span>
        {t('importDialog.safetyExternalBoth', {
          files: secretFiles.slice(0, 3).join(', '),
        })}
      </span>
    )
  }
  if (secretFiles.length > 0) {
    return (
      <span>
        {t('importDialog.safetyExternalSecrets', {
          files: secretFiles.slice(0, 3).join(', '),
        })}
      </span>
    )
  }
  if (hasCredentialSkips) {
    return <span>{t('importDialog.safetyExternalTokens')}</span>
  }
  return <span>{t('importDialog.safetyClean')}</span>
}
