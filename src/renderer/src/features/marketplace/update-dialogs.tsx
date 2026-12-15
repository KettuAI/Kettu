// Centered pre-update guard dialogs for Marketplace extensions:
// 1. NativePluginSessionGuardDialog — protects active desktop plugin sessions (e.g. Remote Desktop)
//    by offering "Update after disconnect" (recommended) vs "Disconnect & update".
// 2. WorkflowUpdateReviewDialog — shows high-risk security diffs (added tools, removed review
//    gates, remote host changes) BEFORE modifying the installed workflow file.

import { useState } from 'react'
import {
  Alert02Icon,
  ComputerIcon,
  PlugSocketIcon,
  Shield01Icon,
  SparklesIcon,
  UserCheck01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { nativePluginLocaleText, type NativePluginRecord } from '@shared/native-plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { SetButton } from '@renderer/features/settings/controls'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { NativePluginIcon } from './native-plugin-icon'
import { Line } from './plugin-install'
import { workflowSubject } from './tile-art'
import { ItemTile } from './tiles'
import { addCommunityWorkflow, type InspectedWorkflowUpdate } from './workflow-actions'
import { workflowName } from './workflow-model'

/** Centered dialog guarding an active live session before updating a desktop native plugin. */
export function NativePluginSessionGuardDialog({
  plugin,
  open,
  onOpenChange,
}: {
  plugin: NativePluginRecord
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const locale = currentLocale()
  const [busy, setBusy] = useState<'defer' | 'now' | null>(null)
  const texts = nativePluginLocaleText(plugin.manifest, locale)
  const activeCount = plugin.activeSessionCount ?? 1
  const deviceLabel = plugin.activeSessionLabel

  const handleDefer = async () => {
    if (busy) return
    setBusy('defer')
    try {
      await window.kettu.nativePlugins.deferUpdate(plugin.id, true)
      toast(t('marketplace:updates.sessionGuard.deferredToast', { name: texts.title }), undefined, {
        tone: 'success',
      })
      onOpenChange(false)
    } catch (err) {
      toast(t('marketplace:nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  const handleDisconnectAndUpdate = async () => {
    if (busy) return
    setBusy('now')
    try {
      onOpenChange(false)
      const next = await window.kettu.nativePlugins.update(plugin.id)
      toast(
        t('marketplace:nativePlugins.toast.updated', {
          name: texts.title,
          version: next.installedVersion ?? next.manifest.version,
        }),
        undefined,
        { tone: 'success' },
      )
    } catch (err) {
      toast(t('marketplace:nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <SettingsDialogContent>
        <SettingsDialogHeader
          title={t('marketplace:updates.sessionGuard.title', { name: texts.title })}
        >
          <span className="mx-dialog-lead">
            <NativePluginIcon id={plugin.id} size="row" />
            <span>
              {plugin.installedVersion && plugin.latestVersion && (
                <span className="mx-ver-bump">
                  v{plugin.installedVersion} → v{plugin.latestVersion}
                </span>
              )}
            </span>
          </span>
        </SettingsDialogHeader>
        <SettingsDialogBody>
          <p className="mx-dialog-copy">
            {deviceLabel
              ? t('marketplace:updates.sessionGuard.bodyNamed', {
                  device: deviceLabel,
                  name: texts.title,
                })
              : t('marketplace:updates.sessionGuard.bodyCount', {
                  count: activeCount,
                  name: texts.title,
                })}
          </p>
          <p className="mx-dialog-hint">{t('marketplace:updates.sessionGuard.hint')}</p>
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <DialogClose render={<SetButton size="md" variant="ghost" disabled={busy !== null} />}>
            {t('common:actions.cancel')}
          </DialogClose>
          <SetButton
            size="md"
            variant="secondary"
            loading={busy === 'now'}
            disabled={busy !== null}
            onClick={() => void handleDisconnectAndUpdate()}
          >
            {t('marketplace:updates.sessionGuard.disconnectNow')}
          </SetButton>
          <SetButton
            size="md"
            variant="primary"
            loading={busy === 'defer'}
            disabled={busy !== null}
            onClick={() => void handleDefer()}
          >
            {t('marketplace:updates.sessionGuard.afterDisconnect')}
          </SetButton>
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}

/**
 * Centered pre-update review dialog for community workflows whose incoming version adds tools,
 * removes a review gate, or changes a remote host. Canceling leaves the installed version untouched.
 */
export function WorkflowUpdateReviewDialog({
  inspected,
  open,
  onOpenChange,
  onApproved,
}: {
  inspected: InspectedWorkflowUpdate
  open: boolean
  onOpenChange: (open: boolean) => void
  onApproved?: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const locale = currentLocale()
  const [busy, setBusy] = useState(false)
  const { entry, listingId, fromVersion, toVersion, diff } = inspected
  const name = workflowName(entry, locale)

  const reviewGateRemoved = diff.riskFlags.includes('review_gate_removed')
  const remoteHostChanged = diff.riskFlags.includes('remote_host_changed')
  const addedHosts = [
    ...new Set([
      ...diff.stepsAdded.map((s) => s.host).filter((h): h is string => Boolean(h)),
      ...diff.stepsModified
        .map((s) => s.hostChanged?.to ?? null)
        .filter((h): h is string => Boolean(h)),
    ]),
  ]

  const handleApprove = async () => {
    if (busy) return
    setBusy(true)
    try {
      await addCommunityWorkflow(
        scope,
        { id: listingId, name },
        { update: true, approve: true, stay: true, tab: 'installed' },
      )
      onApproved?.()
      onOpenChange(false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <SettingsDialogContent>
        <SettingsDialogHeader title={t('marketplace:updates.workflowReview.title', { name })}>
          <span className="mx-dialog-lead">
            <ItemTile subject={workflowSubject(entry)} />
            <span className="mx-ver-bump">
              v{fromVersion} → v{toVersion}
            </span>
          </span>
        </SettingsDialogHeader>
        <SettingsDialogBody>
          <p className="mx-dialog-copy">{t('marketplace:updates.workflowReview.subtitle')}</p>
          <div className="k-mkt-list">
            {diff.toolsAdded.mcp.length > 0 && (
              <Line
                icon={PlugSocketIcon}
                risk="high"
                title={t('marketplace:updates.workflowReview.addedMcp', {
                  count: diff.toolsAdded.mcp.length,
                })}
                note={diff.toolsAdded.mcp.join(', ')}
              />
            )}
            {diff.toolsAdded.skills.length > 0 && (
              <Line
                icon={SparklesIcon}
                risk="high"
                title={t('marketplace:updates.workflowReview.addedSkills', {
                  count: diff.toolsAdded.skills.length,
                })}
                note={diff.toolsAdded.skills.join(', ')}
              />
            )}
            {reviewGateRemoved && (
              <Line
                icon={UserCheck01Icon}
                risk="high"
                title={t('marketplace:updates.workflowReview.reviewGateRemoved')}
                note={t('marketplace:updates.workflowReview.reviewGateRemovedNote')}
              />
            )}
            {remoteHostChanged && (
              <Line
                icon={ComputerIcon}
                risk="high"
                title={t('marketplace:updates.workflowReview.remoteHostChanged')}
                note={
                  addedHosts.length > 0
                    ? addedHosts.join(', ')
                    : t('marketplace:updates.workflowReview.remoteHostChangedNote')
                }
              />
            )}
            {!diff.hasBaseline && (
              <Line
                icon={Shield01Icon}
                title={t('marketplace:updates.workflowReview.noBaseline')}
                note={t('marketplace:updates.workflowReview.noBaselineNote')}
              />
            )}
            {(diff.stepsAdded.length > 0 ||
              diff.stepsModified.length > 0 ||
              diff.stepsRemoved.length > 0) && (
              <Line
                icon={Alert02Icon}
                title={t('marketplace:updates.workflowReview.stepsChanged')}
                note={t('marketplace:updates.workflowReview.stepsSummary', {
                  added: diff.stepsAdded.length,
                  modified: diff.stepsModified.length,
                  removed: diff.stepsRemoved.length,
                })}
              />
            )}
          </div>
          {diff.pinsDropped.length > 0 && (
            <p className="mx-dialog-hint">
              {t('marketplace:updates.workflowReview.pinsDropped', {
                count: diff.pinsDropped.length,
              })}
            </p>
          )}
          <p className="mx-dialog-hint">
            {t('marketplace:updates.workflowReview.keepCurrentHint')}
          </p>
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <DialogClose render={<SetButton size="md" variant="ghost" disabled={busy} />}>
            {t('common:actions.cancel')}
          </DialogClose>
          <SetButton
            size="md"
            variant="primary"
            loading={busy}
            disabled={busy}
            icon={<Icon icon={Shield01Icon} size={14} />}
            onClick={() => void handleApprove()}
          >
            {t('marketplace:updates.workflowReview.updateAndApprove')}
          </SetButton>
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}
