// Centered 640px Migration Wizard Dialog (#3451) across 3 stages:
// 1. On-demand download, signature verification & isolated read-only scan (cancelable)
// 2. Review & confirm with native right-aligned SettingSwitch toggles (ZERO leading checkboxes)
// 3. Idempotent completion receipt with automatic cache cleanup & expandable skipped details

import './migration.css'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircleIcon,
  CheckmarkCircle02Icon,
  RefreshIcon,
  SecurityCheckIcon,
  Shield01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  MIGRATION_SOURCE_LABELS,
  type MigrationApplyPhase,
  type MigrationApplyResult,
  type MigrationPlanPreview,
  type MigrationProgressEvent,
  type SkippedItem,
} from '@shared/migration-contract'
import { Icon } from '@renderer/components/affect/app-shell'
import { Bar } from '@renderer/components/ui/bar'
import { Dialog } from '@renderer/components/ui/dialog'
import { RingSpinner } from '@renderer/components/ui/spinner'
import { SetButton, SettingSwitch } from '@renderer/features/settings/controls'
import { Notice, RowGroup, RowLine, RowShell, RowText } from '@renderer/features/settings/rows'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'
import { SETTINGS_CORE_STYLES } from '@renderer/features/settings/settings-styles'
import { storageBytes } from '@renderer/lib/format'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { usePersistentStyles } from '@renderer/lib/persistent-styles'
import {
  clearMigrationProgress,
  closeMigrationWizard,
  detectMigration,
  migrationAvailability,
  migrationHostKey,
  migrationProgressKey,
  useMigrationStore,
  type MigrationWizardState,
} from '@renderer/stores/migration'

type WizardStage = 'scanning' | 'review' | 'applying' | 'done'
type StepState = 'pending' | 'active' | 'done' | 'error'

function newScanId(): string {
  return `mig-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function newApplyId(): string {
  return `mig-apply-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

const APPLY_PHASE_LABELS = {
  projects: 'settings:migration.wizard.applyingPhaseProjects',
  sessions: 'settings:migration.wizard.applyingPhaseSessions',
  bots: 'settings:migration.wizard.applyingPhaseBots',
  scripts: 'settings:migration.wizard.applyingPhaseScripts',
  cleanup: 'settings:migration.wizard.applyingPhaseCleanup',
} as const satisfies Record<MigrationApplyPhase, string>

/** Why an item was skipped, in the app's language; only `unsupported` needs its own reason. */
const SKIP_REASONS = {
  credential: 'settings:migration.wizard.skipReasons.credential',
  'secret-memory': 'settings:migration.wizard.skipReasons.secret',
  'auth-home': 'settings:migration.wizard.skipReasons.authHome',
  'symlink-escape': 'settings:migration.wizard.skipReasons.outside',
  unsupported: null,
} as const satisfies Record<SkippedItem['category'], string | null>

function summarizeSkipped(items: readonly SkippedItem[]): string {
  const labels = items.slice(0, 3).map((item) => item.label)
  if (items.length <= 3) return labels.join(', ')
  return `${labels.join(', ')} +${items.length - 3}`
}

/** Global host mounted once in App so both Settings and Onboarding can launch the wizard. */
export function MigrationWizardHost() {
  const wizard = useMigrationStore((s) => s.wizard)
  if (!wizard?.open) return null
  return <MigrationWizardDialog key={JSON.stringify(wizard.request)} wizard={wizard} />
}

function MigrationWizardDialog({ wizard }: { wizard: MigrationWizardState }) {
  usePersistentStyles(SETTINGS_CORE_STYLES)
  const { t } = useTranslation(['settings', 'common'])
  const { hostId, request } = wizard

  const [stage, setStage] = useState<WizardStage>('scanning')
  const [scanId, setScanId] = useState<string>(() => newScanId())
  const [scanError, setScanError] = useState<string | null>(null)
  const [preview, setPreview] = useState<MigrationPlanPreview | null>(null)

  // Category switches: Projects, Sessions, Bots default ON; Repo init scripts strictly OFF.
  const [importProjects, setImportProjects] = useState(true)
  const [importSessions, setImportSessions] = useState(true)
  const [importBots, setImportBots] = useState(true)
  const [importRepoInitScripts, setImportRepoInitScripts] = useState(false)

  const [applying, setApplying] = useState(false)
  const [applyId, setApplyId] = useState<string | null>(null)
  const [cancellingApply, setCancellingApply] = useState(false)
  const [applyError, setApplyError] = useState<string | null>(null)
  const [receipt, setReceipt] = useState<MigrationApplyResult | null>(null)
  const [showSkippedDetails, setShowSkippedDetails] = useState(false)

  const notImported = useMemo((): { label: string | null; reason: string }[] => {
    if (!receipt) return []
    return [
      ...receipt.warnings.map((warning) => ({
        label: warning.label ?? null,
        reason: warning.message,
      })),
      ...receipt.skippedItems.map((item) => {
        const key = SKIP_REASONS[item.category]
        return { label: item.label, reason: key ? t(key) : item.reason }
      }),
    ]
  }, [receipt, t])

  /** A count's text, with how many were not imported, Kettu already had and came up again. */
  const receiptValue = (imported: string, failed: number, existing: number, repeated = 0): string =>
    [
      imported,
      failed > 0 ? t('settings:migration.wizard.receiptNotImported', { count: failed }) : null,
      existing > 0 ? t('settings:migration.wizard.receiptExisting', { count: existing }) : null,
      repeated > 0 ? t('settings:migration.wizard.receiptRepeated', { count: repeated }) : null,
    ]
      .filter((part) => part !== null)
      .join(' · ')

  const canRetry =
    useMigrationStore((s) => migrationAvailability(s.byHost[migrationHostKey(hostId)])) !==
      'unavailable' || request.kind === 'offline'

  const activeScanRef = useRef<string | null>(null)
  const activeApplyRef = useRef<string | null>(null)
  const mountedRef = useRef(true)

  const progressKey = migrationProgressKey(hostId, scanId)
  const progress: MigrationProgressEvent | undefined = useMigrationStore(
    (s) => s.progressByKey[progressKey],
  )
  const applyProgressKey = applyId ? migrationProgressKey(hostId, applyId) : null
  const applyProgress: MigrationProgressEvent | undefined = useMigrationStore((s) =>
    applyProgressKey ? s.progressByKey[applyProgressKey] : undefined,
  )

  const toolLabel = useMemo(() => {
    if (preview) return preview.sourceLabel
    if (request.kind === 'source') return MIGRATION_SOURCE_LABELS[request.source]
    return t('settings:migration.wizard.offlineSource')
  }, [preview, request, t])

  useEffect(() => {
    mountedRef.current = true
    activeScanRef.current = scanId

    const promise =
      request.kind === 'source'
        ? hostAt(hostId, 'migration.scan', {
            scanId,
            source: request.source,
            ...(request.sourceDir ? { sourceDir: request.sourceDir } : {}),
          })
        : hostAt(hostId, 'migration.inspectOffline', {
            scanId,
            targetPath: request.targetPath,
          })

    void promise.then(
      (result) => {
        if (!mountedRef.current || activeScanRef.current !== scanId) return
        activeScanRef.current = null
        setPreview(result)
        setImportProjects(result.summary.projectsTotal > 0)
        setImportSessions(result.summary.sessionsTotal > 0)
        setImportBots(result.summary.botsTotal > 0)
        setImportRepoInitScripts(false)
        setStage('review')
        void detectMigration(hostId, true)
      },
      (error: unknown) => {
        if (!mountedRef.current || activeScanRef.current !== scanId) return
        activeScanRef.current = null
        setScanError(errorMessage(error))
        // The host may have changed since the wizard was offered; no retry helps one that cannot.
        if (request.kind === 'source') void detectMigration(hostId, true)
      },
    )

    return () => {
      mountedRef.current = false
      if (activeScanRef.current) {
        const toCancel = activeScanRef.current
        activeScanRef.current = null
        void hostAt(hostId, 'migration.cancelScan', { scanId: toCancel }).catch(() => {})
      }
      clearMigrationProgress(hostId, scanId)
    }
  }, [hostId, request, scanId])

  useEffect(() => {
    return () => {
      if (activeApplyRef.current) {
        const id = activeApplyRef.current
        activeApplyRef.current = null
        clearMigrationProgress(hostId, id)
      }
    }
  }, [hostId])

  const handleCancel = useCallback(() => {
    if (activeScanRef.current) {
      const toCancel = activeScanRef.current
      activeScanRef.current = null
      void hostAt(hostId, 'migration.cancelScan', { scanId: toCancel }).catch(() => {})
    }
    closeMigrationWizard()
  }, [hostId])

  const handleCancelApply = useCallback(() => {
    const id = activeApplyRef.current
    if (!id) {
      closeMigrationWizard()
      return
    }
    if (cancellingApply) {
      activeApplyRef.current = null
      clearMigrationProgress(hostId, id)
      closeMigrationWizard()
      return
    }
    setCancellingApply(true)
    void hostAt(hostId, 'migration.cancelApply', { applyId: id }).then(
      (res) => {
        if (!mountedRef.current || activeApplyRef.current !== id) return
        if (!res.cancelled) {
          activeApplyRef.current = null
          clearMigrationProgress(hostId, id)
          closeMigrationWizard()
        }
      },
      () => {
        // Older remote hosts without migration.cancelApply: close so the user is never trapped.
        if (!mountedRef.current || activeApplyRef.current !== id) return
        activeApplyRef.current = null
        clearMigrationProgress(hostId, id)
        closeMigrationWizard()
      },
    )
  }, [cancellingApply, hostId])

  const handleRetry = useCallback(() => {
    clearMigrationProgress(hostId, scanId)
    if (activeApplyRef.current) {
      clearMigrationProgress(hostId, activeApplyRef.current)
      activeApplyRef.current = null
    }
    setStage('scanning')
    setScanError(null)
    setPreview(null)
    setApplyId(null)
    setCancellingApply(false)
    setApplyError(null)
    setReceipt(null)
    setShowSkippedDetails(false)
    setScanId(newScanId())
  }, [hostId, scanId])

  const handleConfirm = useCallback(async () => {
    if (!preview || applying) return
    const nextApplyId = newApplyId()
    activeApplyRef.current = nextApplyId
    setApplyId(nextApplyId)
    setApplying(true)
    setCancellingApply(false)
    setApplyError(null)
    setStage('applying')
    try {
      const result = await hostAt(hostId, 'migration.apply', {
        applyId: nextApplyId,
        plan: preview.plan,
        ...(preview.offlineHandle ? { offlineHandle: preview.offlineHandle } : {}),
        options: {
          importProjects,
          importSessions,
          importBots,
          importRepoInitScripts,
          clearCacheAfter: true,
        },
      })
      if (!mountedRef.current || activeApplyRef.current !== nextApplyId) return
      setReceipt(result)
      setStage('done')
      void detectMigration(hostId, true)
    } catch (error) {
      if (!mountedRef.current || activeApplyRef.current !== nextApplyId) return
      setApplyError(errorMessage(error))
      setStage('review')
    } finally {
      clearMigrationProgress(hostId, nextApplyId)
      if (activeApplyRef.current === nextApplyId) activeApplyRef.current = null
      if (mountedRef.current) {
        setApplying(false)
        setCancellingApply(false)
      }
    }
  }, [applying, hostId, importBots, importProjects, importRepoInitScripts, importSessions, preview])

  // Nothing was found because it could not be read, which is not the same as nothing being there.
  const unread = preview?.plan.warnings[0]

  const hasAnySelected =
    (preview?.summary.projectsTotal ?? 0) > 0 && importProjects
      ? true
      : (preview?.summary.sessionsTotal ?? 0) > 0 && importSessions
        ? true
        : (preview?.summary.botsTotal ?? 0) > 0 && importBots
          ? true
          : (preview?.summary.repoInitScriptsCount ?? 0) > 0 && importRepoInitScripts

  // Derive Stage 1 3-line step states cleanly from progress + error.
  const stepStates = useMemo((): {
    download: StepState
    verify: StepState
    scan: StepState
    percent: number
  } => {
    if (request.kind === 'offline') {
      return {
        download: 'done',
        verify: 'done',
        scan: scanError ? 'error' : 'active',
        percent: scanError ? 0 : (progress?.percent ?? 55),
      }
    }
    if (scanError) {
      const failedAt = progress?.stage
      if (failedAt === 'downloading' || !failedAt) {
        return { download: 'error', verify: 'pending', scan: 'pending', percent: 0 }
      }
      if (failedAt === 'verifying') {
        return { download: 'done', verify: 'error', scan: 'pending', percent: 0 }
      }
      return { download: 'done', verify: 'done', scan: 'error', percent: 0 }
    }
    const st = progress?.stage ?? 'downloading'
    if (st === 'downloading') {
      return {
        download: 'active',
        verify: 'pending',
        scan: 'pending',
        percent: progress?.percent ?? 22,
      }
    }
    if (st === 'verifying') {
      return {
        download: 'done',
        verify: 'active',
        scan: 'pending',
        percent: progress?.percent ?? 62,
      }
    }
    return { download: 'done', verify: 'done', scan: 'active', percent: progress?.percent ?? 82 }
  }, [progress, request.kind, scanError])

  const expectedApplyTotal = useMemo(() => {
    if (!preview) return 0
    return (
      (importProjects ? preview.plan.projects.length : 0) +
      (importSessions ? preview.plan.sessions.length : 0) +
      (importBots ? preview.plan.bots.length : 0) +
      (importRepoInitScripts ? preview.plan.repoInitScripts.length : 0)
    )
  }, [importBots, importProjects, importRepoInitScripts, importSessions, preview])

  const applyPhase: MigrationApplyPhase =
    applyProgress?.phase ??
    (importProjects && (preview?.plan.projects.length ?? 0) > 0
      ? 'projects'
      : importSessions && (preview?.plan.sessions.length ?? 0) > 0
        ? 'sessions'
        : importBots && (preview?.plan.bots.length ?? 0) > 0
          ? 'bots'
          : importRepoInitScripts && (preview?.plan.repoInitScripts.length ?? 0) > 0
            ? 'scripts'
            : 'cleanup')
  const applyTotal = applyProgress?.total ?? expectedApplyTotal
  const applyProcessed = applyProgress?.processed ?? 0
  const applySucceeded = applyProgress?.succeeded ?? 0
  const applySkipped = applyProgress?.skipped ?? 0
  const applyFailed = applyProgress?.failed ?? 0
  const applyPercent =
    applyProgress?.percent ??
    (applyTotal > 0 ? Math.min(99, Math.round((applyProcessed / applyTotal) * 100)) : 5)

  return (
    <Dialog
      open={wizard.open}
      onOpenChange={(next) => {
        if (next) return
        if (applying) {
          handleCancelApply()
          return
        }
        handleCancel()
      }}
    >
      <SettingsDialogContent className="k-mig-wizard" data-testid="migration-wizard">
        {stage === 'scanning' && (
          <>
            <SettingsDialogHeader
              title={t('settings:migration.wizard.preparingTitle', { tool: toolLabel })}
              showCloseButton
            >
              {t('settings:migration.wizard.preparingSubtitle')}
            </SettingsDialogHeader>
            <SettingsDialogBody>
              <Bar
                className="k-mig-progress"
                value={stepStates.percent}
                label={t('settings:migration.wizard.preparingTitle', { tool: toolLabel })}
              />

              <RowGroup>
                <div className="k-mig-steps">
                  <ScanStepLine
                    state={stepStates.download}
                    label={
                      stepStates.download !== 'error' && progress?.version && progress.sizeBytes
                        ? t('settings:migration.wizard.stepDownloadDone', {
                            version: progress.version,
                            size: storageBytes(progress.sizeBytes),
                          })
                        : t('settings:migration.wizard.stepDownload')
                    }
                  />
                  <ScanStepLine
                    state={stepStates.verify}
                    label={
                      stepStates.verify !== 'error' && progress?.sha256Prefix
                        ? t('settings:migration.wizard.stepVerifyDone', {
                            hash: progress.sha256Prefix,
                          })
                        : t('settings:migration.wizard.stepVerify')
                    }
                  />
                  <ScanStepLine
                    state={stepStates.scan}
                    label={t('settings:migration.wizard.stepScan', { tool: toolLabel })}
                  />
                </div>
              </RowGroup>

              {scanError && (
                <Notice
                  variant="error"
                  title={t('settings:migration.wizard.scanFailedTitle')}
                  action={
                    canRetry ? (
                      <SetButton icon={<Icon icon={RefreshIcon} size={14} />} onClick={handleRetry}>
                        {t('common:actions.retry')}
                      </SetButton>
                    ) : undefined
                  }
                >
                  {scanError}
                </Notice>
              )}
            </SettingsDialogBody>
            <SettingsDialogFooter start={t('settings:migration.wizard.readOnlyFooterNote')}>
              <SetButton variant="secondary" onClick={handleCancel}>
                {t('common:actions.cancel')}
              </SetButton>
            </SettingsDialogFooter>
          </>
        )}

        {stage === 'review' && preview && (
          <>
            <SettingsDialogHeader
              title={t('settings:migration.wizard.reviewTitle', { tool: toolLabel })}
              actions={
                preview.migrator ? (
                  <span className="k-mig-pill" data-tone="verified">
                    <Icon icon={SecurityCheckIcon} size={13} />
                    {`v${preview.migrator.version} · ${storageBytes(preview.migrator.sizeBytes)}`}
                  </span>
                ) : (
                  <span className="k-mig-pill" data-tone="verified">
                    <Icon icon={SecurityCheckIcon} size={13} />
                    {t('settings:migration.wizard.offlineBadge')}
                  </span>
                )
              }
            >
              {t('settings:migration.wizard.reviewSubtitle', { tool: toolLabel })}
            </SettingsDialogHeader>

            <SettingsDialogBody>
              {preview.summary.projectsTotal === 0 &&
              preview.summary.sessionsTotal === 0 &&
              preview.summary.botsTotal === 0 &&
              preview.summary.repoInitScriptsCount === 0 ? (
                <Notice
                  variant={unread ? 'error' : 'info'}
                  title={
                    unread
                      ? t('settings:migration.wizard.unreadableTitle', { tool: toolLabel })
                      : t('settings:migration.wizard.emptyTitle', { tool: toolLabel })
                  }
                >
                  {unread
                    ? t('settings:migration.wizard.unreadableDescription', {
                        tool: toolLabel,
                        reason: unread.message,
                      })
                    : t('settings:migration.wizard.emptyDescription')}
                </Notice>
              ) : (
                <>
                  {(preview.summary.projectsTotal > 0 ||
                    preview.summary.sessionsTotal > 0 ||
                    preview.summary.botsTotal > 0) && (
                    <div>
                      <div className="k-mig-wizard__subhead">
                        <span className="k-mig-wizard__subhead-title">
                          {t('settings:migration.wizard.willMigrateHeading')}
                        </span>
                        <span className="k-mig-wizard__subhead-note">
                          {t('settings:migration.wizard.autoDeduplicated')}
                        </span>
                      </div>
                      <RowGroup>
                        {preview.summary.projectsTotal > 0 && (
                          <RowShell>
                            <RowLine
                              text={
                                <RowText
                                  name={
                                    <span className="k-mig-wizard__row-head">
                                      <span>
                                        {t('settings:migration.wizard.projectsCount', {
                                          count: preview.summary.projectsTotal,
                                        })}
                                      </span>
                                      {preview.summary.projectsAlreadyAdded > 0 && (
                                        <span className="k-mig-wizard__inline-note">
                                          {t('settings:migration.wizard.projectsAlreadyAdded', {
                                            count: preview.summary.projectsAlreadyAdded,
                                          })}
                                        </span>
                                      )}
                                      {(preview.summary.projectsRepeated ?? 0) > 0 && (
                                        <span className="k-mig-wizard__inline-note">
                                          {t('settings:migration.wizard.projectsRepeated', {
                                            count: preview.summary.projectsRepeated,
                                          })}
                                        </span>
                                      )}
                                    </span>
                                  }
                                  description={
                                    preview.summary.externalWorktreesCount > 0
                                      ? t('settings:migration.wizard.projectsDescWithWorktrees', {
                                          names: preview.summary.projectNames
                                            .slice(0, 4)
                                            .join(', '),
                                          worktrees: preview.summary.externalWorktreesCount,
                                        })
                                      : preview.summary.projectNames.slice(0, 5).join(', ')
                                  }
                                />
                              }
                            >
                              <SettingSwitch
                                label={t('settings:migration.wizard.projectsToggleLabel')}
                                checked={importProjects}
                                disabled={applying}
                                onChange={setImportProjects}
                              />
                            </RowLine>
                          </RowShell>
                        )}

                        {preview.summary.sessionsTotal > 0 && (
                          <RowShell>
                            <RowLine
                              text={
                                <RowText
                                  name={
                                    <span className="k-mig-wizard__row-head">
                                      <span>
                                        {t('settings:migration.wizard.sessionsCount', {
                                          count: preview.summary.sessionsTotal,
                                        })}
                                      </span>
                                      {preview.summary.sessionsNativeCount > 0 && (
                                        <span className="k-mig-pill" data-tone="verified">
                                          {t('settings:migration.wizard.sessionsNativePill', {
                                            count: preview.summary.sessionsNativeCount,
                                          })}
                                        </span>
                                      )}
                                      {preview.summary.sessionsReplicaCount > 0 && (
                                        <span className="k-mig-pill" data-tone="muted">
                                          {t('settings:migration.wizard.sessionsReplicaPill', {
                                            count: preview.summary.sessionsReplicaCount,
                                          })}
                                        </span>
                                      )}
                                      {preview.summary.sessionsAlreadyImported > 0 && (
                                        <span className="k-mig-wizard__inline-note">
                                          {t('settings:migration.wizard.sessionsAlreadyImported', {
                                            count: preview.summary.sessionsAlreadyImported,
                                          })}
                                        </span>
                                      )}
                                    </span>
                                  }
                                  description={t('settings:migration.wizard.sessionsDesc')}
                                />
                              }
                            >
                              <SettingSwitch
                                label={t('settings:migration.wizard.sessionsToggleLabel')}
                                checked={importSessions}
                                disabled={applying}
                                onChange={setImportSessions}
                              />
                            </RowLine>
                          </RowShell>
                        )}

                        {preview.summary.botsTotal > 0 && (
                          <RowShell>
                            <RowLine
                              text={
                                <RowText
                                  name={
                                    <span className="k-mig-wizard__row-head">
                                      <span>
                                        {t('settings:migration.wizard.botsCount', {
                                          count: preview.summary.botsTotal,
                                          names: preview.summary.botNames.slice(0, 3).join(', '),
                                        })}
                                      </span>
                                      {preview.summary.botPausedRoutinesCount > 0 && (
                                        <span className="k-mig-pill" data-tone="warn">
                                          {t('settings:migration.wizard.botsRoutinesPausedPill', {
                                            count: preview.summary.botPausedRoutinesCount,
                                          })}
                                        </span>
                                      )}
                                    </span>
                                  }
                                  description={t('settings:migration.wizard.botsDesc', {
                                    memories: preview.summary.botMemoriesCount,
                                    skills: preview.summary.botSkillRefsCount,
                                  })}
                                />
                              }
                            >
                              <SettingSwitch
                                label={t('settings:migration.wizard.botsToggleLabel')}
                                checked={importBots}
                                disabled={applying}
                                onChange={setImportBots}
                              />
                            </RowLine>
                          </RowShell>
                        )}
                      </RowGroup>
                    </div>
                  )}

                  {(preview.summary.repoInitScriptsCount > 0 ||
                    preview.summary.skippedCount > 0) && (
                    <div>
                      <div className="k-mig-wizard__subhead">
                        <span className="k-mig-wizard__subhead-title">
                          {t('settings:migration.wizard.reviewOrSkippedHeading')}
                        </span>
                      </div>

                      {preview.summary.repoInitScriptsCount > 0 && (
                        <RowGroup>
                          <RowShell>
                            <RowLine
                              text={
                                <RowText
                                  name={
                                    <span className="k-mig-wizard__row-head">
                                      <span>
                                        {t('settings:migration.wizard.initScriptsCount', {
                                          count: preview.summary.repoInitScriptsCount,
                                          files: preview.summary.repoInitScriptFilenames
                                            .slice(0, 3)
                                            .join(', '),
                                        })}
                                      </span>
                                      <span className="k-mig-pill" data-tone="warn">
                                        {t('settings:migration.wizard.offByDefaultPill')}
                                      </span>
                                    </span>
                                  }
                                  description={t('settings:migration.wizard.initScriptsDesc', {
                                    preview:
                                      preview.summary.repoInitScriptPreviews[0] ??
                                      preview.summary.repoInitScriptFilenames[0] ??
                                      '',
                                  })}
                                />
                              }
                            >
                              <SettingSwitch
                                label={t('settings:migration.wizard.initScriptsToggleLabel')}
                                checked={importRepoInitScripts}
                                disabled={applying}
                                onChange={setImportRepoInitScripts}
                              />
                            </RowLine>
                          </RowShell>
                        </RowGroup>
                      )}

                      {preview.summary.skippedCount > 0 && (
                        <div className="k-mig-wizard__shield mt-2.5" role="note">
                          <span className="k-mig-wizard__shield-icon" aria-hidden>
                            <Icon icon={Shield01Icon} size={15} />
                          </span>
                          <span>
                            {t('settings:migration.wizard.skippedSensitiveSummary', {
                              count: preview.summary.skippedCount,
                              items: summarizeSkipped(preview.summary.skippedItems),
                            })}
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}

              {applyError && (
                <Notice variant="error" title={t('settings:migration.wizard.applyFailedTitle')}>
                  {applyError}
                </Notice>
              )}
            </SettingsDialogBody>

            <SettingsDialogFooter
              start={
                preview.migrator
                  ? t('settings:migration.wizard.autoClearFooterWithSize', {
                      size: storageBytes(preview.migrator.sizeBytes),
                    })
                  : t('settings:migration.wizard.autoClearFooter')
              }
            >
              <SetButton variant="secondary" disabled={applying} onClick={handleCancel}>
                {t('common:actions.cancel')}
              </SetButton>
              <SetButton
                variant="primary"
                loading={applying}
                disabled={applying || !hasAnySelected}
                onClick={() => void handleConfirm()}
                data-testid="migration-confirm"
              >
                {t('settings:migration.wizard.confirmMigration')}
              </SetButton>
            </SettingsDialogFooter>
          </>
        )}

        {stage === 'applying' && preview && (
          <>
            <SettingsDialogHeader
              title={t('settings:migration.wizard.applyingTitle', { tool: toolLabel })}
              showCloseButton
              actions={
                preview.migrator ? (
                  <span className="k-mig-pill" data-tone="verified">
                    <Icon icon={SecurityCheckIcon} size={13} />
                    {`v${preview.migrator.version} · ${storageBytes(preview.migrator.sizeBytes)}`}
                  </span>
                ) : (
                  <span className="k-mig-pill" data-tone="verified">
                    <Icon icon={SecurityCheckIcon} size={13} />
                    {t('settings:migration.wizard.offlineBadge')}
                  </span>
                )
              }
            >
              {cancellingApply
                ? t('settings:migration.wizard.cancellingSubtitle')
                : t('settings:migration.wizard.applyingSubtitle', { tool: toolLabel })}
            </SettingsDialogHeader>

            <SettingsDialogBody>
              <Bar
                className="k-mig-progress"
                value={applyPercent}
                label={t('settings:migration.wizard.applyingTitle', { tool: toolLabel })}
              />

              <div className="k-mig-apply-status">
                <span className="k-mig-apply-status__phase">
                  <RingSpinner />
                  <span>
                    {cancellingApply
                      ? t('settings:migration.wizard.cancellingPhase')
                      : t(APPLY_PHASE_LABELS[applyPhase])}
                  </span>
                </span>
                {applyTotal > 0 && (
                  <span className="k-mig-apply-status__count">
                    {t('settings:migration.wizard.applyCounter', {
                      processed: applyProcessed,
                      total: applyTotal,
                    })}
                  </span>
                )}
              </div>

              <RowGroup>
                <div className="k-mig-receipt-row">
                  <span className="k-mig-receipt-label">
                    {t('settings:migration.wizard.applyingImportedLabel')}
                  </span>
                  <span
                    className={
                      applySucceeded > 0
                        ? 'k-mig-receipt-value k-mig-num'
                        : 'k-mig-receipt-value k-mig-receipt-value--muted k-mig-num'
                    }
                  >
                    {applySucceeded}
                  </span>
                </div>
                <div className="k-mig-receipt-row">
                  <span className="k-mig-receipt-label">
                    {t('settings:migration.wizard.applyingSkippedLabel')}
                  </span>
                  <span className="k-mig-receipt-value k-mig-receipt-value--muted k-mig-num">
                    {applySkipped}
                  </span>
                </div>
                <div className="k-mig-receipt-row">
                  <span className="k-mig-receipt-label">
                    {t('settings:migration.wizard.applyingFailedLabel')}
                  </span>
                  <span className="k-mig-receipt-value k-mig-receipt-value--muted k-mig-num">
                    {applyFailed}
                  </span>
                </div>
              </RowGroup>
            </SettingsDialogBody>

            <SettingsDialogFooter
              start={t(
                cancellingApply
                  ? 'settings:migration.wizard.cancellingFooterNote'
                  : 'settings:migration.wizard.applyingFooterNote',
              )}
            >
              <SetButton
                variant="secondary"
                loading={cancellingApply}
                disabled={cancellingApply}
                onClick={handleCancelApply}
                data-testid="migration-cancel-apply"
              >
                {t(
                  cancellingApply
                    ? 'settings:migration.wizard.cancellingButton'
                    : 'common:actions.cancel',
                )}
              </SetButton>
            </SettingsDialogFooter>
          </>
        )}

        {stage === 'done' && receipt && (
          <>
            <SettingsDialogHeader
              title={
                <span className="k-mig-done-title">
                  <span
                    className={
                      receipt.cancelled
                        ? 'k-mig-done-icon k-mig-done-icon--stopped'
                        : 'k-mig-done-icon'
                    }
                    aria-hidden
                  >
                    <Icon
                      icon={receipt.cancelled ? AlertCircleIcon : CheckmarkCircle02Icon}
                      size={20}
                    />
                  </span>
                  <span>
                    {t(
                      receipt.cancelled
                        ? 'settings:migration.wizard.cancelledTitle'
                        : 'settings:migration.wizard.doneTitle',
                      { tool: toolLabel },
                    )}
                  </span>
                </span>
              }
            >
              {receipt.cancelled
                ? t('settings:migration.wizard.cancelledSubtitle')
                : receipt.cacheCleared
                  ? t('settings:migration.wizard.doneSubtitleCacheCleared')
                  : t('settings:migration.wizard.doneSubtitle')}
            </SettingsDialogHeader>

            <SettingsDialogBody>
              <RowGroup>
                <div className="k-mig-receipt-row">
                  <span className="k-mig-receipt-label">
                    {t('settings:migration.wizard.receiptProjects')}
                  </span>
                  <span className="k-mig-receipt-value">
                    {receiptValue(
                      t('settings:migration.wizard.receiptCount', {
                        count: receipt.projectsAdded,
                      }),
                      receipt.projectsFailed ?? 0,
                      // An older host counts projects it could not find among these.
                      receipt.projectsFailed === undefined ? 0 : receipt.projectsSkipped,
                      receipt.projectsRepeated,
                    )}
                  </span>
                </div>
                <div className="k-mig-receipt-row">
                  <span className="k-mig-receipt-label">
                    {t('settings:migration.wizard.receiptSessions')}
                  </span>
                  <span className="k-mig-receipt-value">
                    {receiptValue(
                      receipt.sessionsImported > 0
                        ? t('settings:migration.wizard.receiptSessionsDetail', {
                            count: receipt.sessionsImported,
                            native: receipt.sessionsNativeImported,
                            replica: receipt.sessionsReplicaImported,
                          })
                        : t('settings:migration.wizard.receiptCount', { count: 0 }),
                      receipt.sessionsFailed,
                      receipt.sessionsSkipped,
                    )}
                  </span>
                </div>
                {receipt.botsCreated > 0 && (
                  <div className="k-mig-receipt-row">
                    <span className="k-mig-receipt-label">
                      {t('settings:migration.wizard.receiptBots')}
                    </span>
                    <span className="k-mig-receipt-value">
                      {receipt.botRoutinesCreatedPaused > 0
                        ? t('settings:migration.wizard.receiptBotsPaused', {
                            count: receipt.botsCreated,
                          })
                        : t('settings:migration.wizard.receiptCount', {
                            count: receipt.botsCreated,
                          })}
                    </span>
                  </div>
                )}
                {receipt.repoInitScriptsSaved > 0 && (
                  <div className="k-mig-receipt-row">
                    <span className="k-mig-receipt-label">
                      {t('settings:migration.wizard.receiptInitScripts')}
                    </span>
                    <span className="k-mig-receipt-value">
                      {t('settings:migration.wizard.receiptInitScriptsValue', {
                        count: receipt.repoInitScriptsSaved,
                      })}
                    </span>
                  </div>
                )}
                <div className="k-mig-receipt-row">
                  <span className="k-mig-receipt-label">
                    {t('settings:migration.wizard.receiptSkipped')}
                  </span>
                  <span className="k-mig-receipt-value k-mig-receipt-value--muted">
                    {t('settings:migration.wizard.receiptSkippedValue', {
                      count: receipt.skippedItems.length,
                    })}
                  </span>
                </div>
              </RowGroup>

              {showSkippedDetails && notImported.length > 0 && (
                <div
                  className="k-mig-skipped-list"
                  role="region"
                  aria-label={t('settings:migration.wizard.viewSkipped')}
                >
                  {notImported.map((item, idx) => (
                    <div key={idx} className="k-mig-skipped-item">
                      {item.label && <b>{item.label}</b>}
                      <small>{item.reason}</small>
                    </div>
                  ))}
                </div>
              )}

              {receipt.errors.length > 0 && (
                <Notice variant="warning" title={t('settings:migration.wizard.partialErrorsTitle')}>
                  {receipt.errors.slice(0, 3).join(' · ')}
                </Notice>
              )}
            </SettingsDialogBody>

            <SettingsDialogFooter
              start={t('settings:migration.wizard.sourceUntouchedFooter', { tool: toolLabel })}
            >
              {notImported.length > 0 && (
                <SetButton
                  variant="secondary"
                  onClick={() => setShowSkippedDetails((prev) => !prev)}
                >
                  {showSkippedDetails
                    ? t('settings:migration.wizard.hideSkipped')
                    : t('settings:migration.wizard.viewSkipped')}
                </SetButton>
              )}
              <SetButton variant="primary" onClick={closeMigrationWizard}>
                {t('common:actions.done')}
              </SetButton>
            </SettingsDialogFooter>
          </>
        )}
      </SettingsDialogContent>
    </Dialog>
  )
}

function ScanStepLine({ state, label }: { state: StepState; label: string }) {
  return (
    <div className="k-mig-step" data-state={state}>
      <span className="k-mig-step__icon" aria-hidden>
        {state === 'done' ? (
          <Icon icon={CheckmarkCircle02Icon} size={16} />
        ) : state === 'active' ? (
          <RingSpinner />
        ) : state === 'error' ? (
          <Icon icon={AlertCircleIcon} size={16} />
        ) : (
          <span className="k-mig-step__dot" />
        )}
      </span>
      <span>{label}</span>
    </div>
  )
}
