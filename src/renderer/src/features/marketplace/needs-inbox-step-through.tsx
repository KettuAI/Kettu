// Single-panel step-through modal rendered over the Needs you inbox for both "Go through them"
// (walking through one computer's issues one after another) and "Sign in on each" / multi-host
// fixing (walking through one thing across several computers).

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert02Icon,
  ArrowUpRight01Icon,
  CheckmarkCircle02Icon,
  ComputerTerminal01Icon,
  PaintBoardIcon,
  RefreshIcon,
  Shield01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { InboxOccurrence } from '@shared/marketplace-inbox'
import { missingSettings } from '@shared/plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Dialog } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { HostScopeContext, scopeOfHost } from '@renderer/stores/host-scope'
import { setMarketplaceSubtab } from '@renderer/stores/view'
import { useWorkflowsStore, workflowsKey } from '@renderer/stores/workflows'
import { changeServer } from './actions'
import { describeAttention } from './computer-attention'
import { failureId, retryInstallFailure, useInstallFailures } from './computer-failures'
import { openThing, type ThingRead } from './computer-things'
import { HostTile } from './host-tile'
import { McpConnectionStage } from './mcp-connection-stage'
import { DriftDialog } from './mcp-terminal'
import { McpToolChangesDialog } from './mcp-tool-changes'
import { oauthFlow } from './model'
import { useNativePluginsStore } from './native-plugin-hooks'
import type { InboxLookups } from './needs-inbox-data'
import { closeMarketInbox } from './needs-inbox-store'
import { PluginUpdateDialog } from './plugin-install'
import { openPluginPage } from './plugin-landing'
import { PluginSettingRow } from './plugin-settings'
import { ThingTile } from './thing-parts'
import { WorkflowUpdateReviewDialog } from './update-dialogs'
import {
  inspectCommunityWorkflowUpdate,
  retryWorkflows,
  type InspectedWorkflowUpdate,
} from './workflow-actions'
import { awaitsApproval } from './workflow-model'

type StepOutcome = 'done' | 'skipped'

const occId = (occ: InboxOccurrence): string => `${occ.hostId ?? ''}|${occ.thingKey}`

export interface StepThroughRequest {
  title: string
  subtitle?: string
  items: InboxOccurrence[]
}

/**
 * Steps through one or more occurrences in a single dialog over the inbox. Automatically detects
 * when the current occurrence is resolved in its host store and moves on to the next one.
 */
export function InboxStepThroughDialog({
  request,
  activeOccurrenceIds,
  lookups,
  onClose,
}: {
  request: StepThroughRequest | null
  activeOccurrenceIds: ReadonlySet<string>
  lookups: InboxLookups
  onClose: () => void
}) {
  return (
    <Dialog
      protected
      surface="install"
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <SettingsDialogContent className="mk-ib-step-dialog">
        {request && (
          <StepThroughBody
            key={`${request.title}|${request.items.map(occId).join(',')}`}
            request={request}
            activeOccurrenceIds={activeOccurrenceIds}
            lookups={lookups}
            onClose={onClose}
          />
        )}
      </SettingsDialogContent>
    </Dialog>
  )
}

function StepThroughBody({
  request,
  activeOccurrenceIds,
  lookups,
  onClose,
}: {
  request: StepThroughRequest
  activeOccurrenceIds: ReadonlySet<string>
  lookups: InboxLookups
  onClose: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const [outcomes, setOutcomes] = useState<Record<string, StepOutcome>>({})
  const autoAdvanceTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const currentIndex = useMemo(
    () => request.items.findIndex((item) => !outcomes[occId(item)]),
    [request.items, outcomes],
  )
  const current = currentIndex >= 0 ? request.items[currentIndex]! : null
  const currentKey = current ? occId(current) : null
  const isResolved = currentKey !== null && !activeOccurrenceIds.has(currentKey)

  useEffect(() => {
    if (!currentKey || !isResolved) return
    autoAdvanceTimer.current = setTimeout(() => {
      setOutcomes((prev) => (prev[currentKey] ? prev : { ...prev, [currentKey]: 'done' }))
    }, 350)
    return () => {
      if (autoAdvanceTimer.current) {
        clearTimeout(autoAdvanceTimer.current)
        autoAdvanceTimer.current = null
      }
    }
  }, [currentKey, isResolved])

  const allDone = current === null
  const doneCount = Object.values(outcomes).filter((v) => v === 'done').length
  const total = request.items.length

  const skipCurrent = () => {
    if (!currentKey) return
    setOutcomes((prev) => ({ ...prev, [currentKey]: 'skipped' }))
  }

  const markCurrentDone = () => {
    if (!currentKey) return
    setOutcomes((prev) => ({ ...prev, [currentKey]: 'done' }))
  }

  const headerSub =
    total > 1
      ? t('marketplace:inbox.step.progress', {
          current: Math.min(currentIndex >= 0 ? currentIndex + 1 : total, total),
          total,
          done: doneCount,
        })
      : (request.subtitle ?? current?.hostName ?? '')

  return (
    <>
      <SettingsDialogHeader title={request.title}>{headerSub}</SettingsDialogHeader>
      <SettingsDialogBody className="mk-ib-step__body">
        {total > 1 && (
          <div className="mk-ib-step__track" role="list" aria-label={request.title}>
            {request.items.map((item, index) => {
              const id = occId(item)
              const outcome = outcomes[id]
              const state = outcome ?? (index === currentIndex ? 'now' : 'next')
              const comp = lookups.computerById.get(item.hostId)
              const singleThing = request.items.every(
                (entry) => entry.thingKey === request.items[0]?.thingKey,
              )
              return (
                <div key={id} className="mk-ib-step__pill" data-state={state} role="listitem">
                  {outcome === 'done' ? (
                    <Icon icon={Tick02Icon} size={12} />
                  ) : singleThing && comp ? (
                    <HostTile facts={comp} size="xs" />
                  ) : (
                    <span className="mk-ib-step__num">{index + 1}</span>
                  )}
                  <span>{singleThing ? item.hostName : item.name}</span>
                </div>
              )
            })}
          </div>
        )}

        {allDone ? (
          <div className="mk-ib-step__done">
            <span className="mk-ib-empty__ic" aria-hidden="true">
              <Icon icon={CheckmarkCircle02Icon} size={22} />
            </span>
            <b>{t('marketplace:inbox.step.finishedTitle')}</b>
            <p>{t('marketplace:inbox.step.finishedBody', { done: doneCount, total })}</p>
          </div>
        ) : (
          <HostScopeContext.Provider value={scopeOfHost(current.hostId)}>
            <StepContent
              occ={current}
              resolved={isResolved}
              lookups={lookups}
              onResolved={markCurrentDone}
              onNavigateAway={() => {
                onClose()
                closeMarketInbox()
              }}
            />
          </HostScopeContext.Provider>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter>
        {allDone ? (
          <Button size="md" variant="primary" onClick={onClose}>
            {t('common:actions.done')}
          </Button>
        ) : (
          <>
            <Button size="md" variant="ghost" onClick={onClose}>
              {total > 1
                ? t('marketplace:computers.signIn.finishLater')
                : t('common:actions.close')}
            </Button>
            {total > 1 && (
              <Button size="md" variant="secondary" onClick={skipCurrent}>
                {t('marketplace:inbox.step.skip')}
              </Button>
            )}
          </>
        )}
      </SettingsDialogFooter>
    </>
  )
}

function StepContent({
  occ,
  resolved,
  lookups,
  onResolved,
  onNavigateAway,
}: {
  occ: InboxOccurrence
  resolved: boolean
  lookups: InboxLookups
  onResolved: () => void
  onNavigateAway: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = scopeOfHost(occ.hostId)
  const computer = lookups.computerById.get(occ.hostId)
  const read: ThingRead | null =
    lookups.reads.get(occ.hostId)?.find((candidate) => candidate.thing.key === occ.thingKey) ??
    lookups.refs.get(occ.thingKey) ??
    null
  const failure = useInstallFailures((s) => s.failures[failureId(occ.hostId, occ.thingKey)])
  const [busy, setBusy] = useState(false)
  const [subDialog, setSubDialog] = useState<
    'mcp-tools' | 'plugin-update' | 'drift' | { workflow: InspectedWorkflowUpdate } | null
  >(null)

  // Live host-scoped entities so settings edits and OAuth sign-ins update inline immediately.
  const sourcePlugin = read?.source.kind === 'plugin' ? read.source.plugin : null
  const sourceServer = read?.source.kind === 'mcp' ? read.source.server : null
  const sourceWorkflowId = read?.source.kind === 'workflow' ? read.source.entryId : null

  const livePlugin = scope.useMarketplaceStore((s) =>
    sourcePlugin ? (s.plugins?.find((p) => p.id === sourcePlugin.id) ?? sourcePlugin) : null,
  )
  const liveServer = scope.useSettingsStore((s) =>
    sourceServer
      ? (s.settings.marketplace.mcp.find((m) => m.id === sourceServer.id) ?? sourceServer)
      : null,
  )
  const liveToolChanges = scope.useMarketplaceStore((s) =>
    liveServer ? (s.mcpToolChanges[liveServer.id] ?? null) : null,
  )
  const liveWorkflowEntry = useWorkflowsStore((s) =>
    sourceWorkflowId
      ? (s.byHost[workflowsKey(occ.hostId)]?.entries.find((e) => e.id === sourceWorkflowId) ?? null)
      : null,
  )

  const driftRow = occ.thingKey.startsWith('terminal-drift:')
    ? (lookups.terminalDriftByKey.get(`${occ.hostId ?? ''}|${occ.thingKey}`) ?? null)
    : null

  const attention = computer
    ? describeAttention(
        t,
        { why: occ.why, notInstalled: occ.notInstalled, reason: occ.reason },
        read,
        computer,
        failure,
      )
    : null

  if (resolved) {
    return (
      <div className="mk-ib-step__resolved" role="status">
        <Icon icon={CheckmarkCircle02Icon} size={18} />
        <span>{t('marketplace:inbox.step.resolvedItem', { name: occ.name })}</span>
      </div>
    )
  }

  const lead = (
    <div className="mk-ib-step__lead">
      {occ.thingKey.startsWith('terminal-drift:') ? (
        <span className="mx-ic__tile" aria-hidden="true">
          <Icon icon={ComputerTerminal01Icon} size={18} />
        </span>
      ) : occ.kind === 'themes' ? (
        <span className="mx-ic__tile" aria-hidden="true">
          <Icon icon={PaintBoardIcon} size={18} />
        </span>
      ) : (
        <ThingTile read={read} />
      )}
      <div className="mk-ib-step__lead-text">
        <div className="mk-ib-step__lead-name">
          <span>{occ.name}</span>
          {computer && <small>· {computer.name}</small>}
        </div>
        {attention && (
          <div className="mk-ib-step__lead-sub">
            <span
              className={
                occ.category === 'sign-in' || occ.category === 'not-installed'
                  ? 'mk-ib-warn'
                  : undefined
              }
            >
              {attention.marker}
            </span>
            {attention.note && <span> · {attention.note}</span>}
          </div>
        )}
      </div>
    </div>
  )

  // 1. Failed install
  if (occ.notInstalled) {
    return (
      <div className="mk-ib-step__card">
        {lead}
        <div className="mk-ib-step__acts">
          {failure && (
            <Button
              size="sm"
              variant="primary"
              loading={busy}
              icon={<Icon icon={RefreshIcon} size={14} />}
              onClick={() => {
                setBusy(true)
                void retryInstallFailure(failure)
                window.setTimeout(() => setBusy(false), 800)
              }}
            >
              {t('marketplace:mcp.retry')}
            </Button>
          )}
        </div>
      </div>
    )
  }

  // 2. MCP OAuth sign-in
  if (liveServer && occ.why === 'sign-in') {
    const hasOAuth = Boolean(oauthFlow(liveServer.spec))
    const detectOAuth = async () => {
      if (liveServer.spec.type !== 'http') return
      setBusy(true)
      try {
        const { oauth } = await scope.request('market.detectSignIn', {
          url: liveServer.spec.url,
          headers: [],
        })
        if (!oauth) {
          toast(t('marketplace:mcp.agentSignIn'), undefined, { tone: 'warning' })
          return
        }
        await changeServer(scope, liveServer.id, (current) =>
          current.spec.type === 'http' ? { ...current, spec: { ...current.spec, oauth } } : current,
        )
      } catch {
        toast(t('marketplace:mcp.signInFailed'), undefined, { tone: 'warning' })
      } finally {
        setBusy(false)
      }
    }

    return (
      <div className="mk-ib-step__card">
        {lead}
        {hasOAuth ? (
          <McpConnectionStage server={liveServer} />
        ) : (
          <div className="mk-ib-step__acts">
            <Button size="sm" variant="primary" loading={busy} onClick={() => void detectOAuth()}>
              {t('marketplace:mcp.signIn')}
            </Button>
          </div>
        )}
      </div>
    )
  }

  // 3. MCP connection error
  if (liveServer && occ.why === 'failed') {
    return (
      <div className="mk-ib-step__card">
        {lead}
        <div className="mk-ib-step__acts">
          <Button
            size="sm"
            variant="primary"
            loading={busy}
            icon={<Icon icon={RefreshIcon} size={14} />}
            onClick={() => {
              setBusy(true)
              void scope
                .request('market.checkMcp', { serverId: liveServer.id })
                .catch(() =>
                  toast(t('marketplace:mcp.checkFailed'), undefined, { tone: 'warning' }),
                )
                .finally(() => setBusy(false))
            }}
          >
            {t('marketplace:mcp.retry')}
          </Button>
          {read && (
            <Button
              size="sm"
              variant="ghost"
              icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
              onClick={() => {
                onNavigateAway()
                openThing(read)
              }}
            >
              {t('marketplace:inbox.step.openPage')}
            </Button>
          )}
        </div>
      </div>
    )
  }

  // 4. MCP tool changes review
  if (liveServer && occ.why === 'review') {
    return (
      <div className="mk-ib-step__card">
        {lead}
        <div className="mk-ib-step__acts">
          <Button size="sm" variant="primary" onClick={() => setSubDialog('mcp-tools')}>
            {t('marketplace:mcp.review')}
          </Button>
        </div>
        {subDialog === 'mcp-tools' && (
          <McpToolChangesDialog
            server={liveServer}
            changes={liveToolChanges}
            open
            onOpenChange={(open) => {
              if (!open) setSubDialog(null)
            }}
          />
        )}
      </div>
    )
  }

  // 5. Terminal MCP drift
  if (driftRow) {
    return (
      <div className="mk-ib-step__card">
        {lead}
        <div className="mk-ib-step__acts">
          <Button size="sm" variant="primary" onClick={() => setSubDialog('drift')}>
            {t('marketplace:mcp.review')}
          </Button>
        </div>
        {subDialog === 'drift' && <DriftDialog row={driftRow} close={() => setSubDialog(null)} />}
      </div>
    )
  }

  // 6. Plugin missing required settings (inline form right over the inbox)
  if (livePlugin && occ.why === 'setup') {
    const missing = missingSettings(livePlugin)
    return (
      <div className="mk-ib-step__card">
        {lead}
        {missing.length > 0 && (
          <div className="mk-ib-step__settings ui-sg-card">
            {missing.map((setting, idx) => (
              <PluginSettingRow
                key={setting.key}
                plugin={livePlugin}
                setting={setting}
                focus={idx === 0}
              />
            ))}
          </div>
        )}
        <div className="mk-ib-step__acts">
          <Button
            size="sm"
            variant="ghost"
            icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
            onClick={() => {
              onNavigateAway()
              openPluginPage(livePlugin.id, { setup: true, hostId: occ.hostId })
            }}
          >
            {t('marketplace:inbox.step.openPage')}
          </Button>
        </div>
      </div>
    )
  }

  // 7. Plugin held permission update
  if (livePlugin && occ.why === 'review' && livePlugin.held) {
    return (
      <div className="mk-ib-step__card">
        {lead}
        <div className="mk-ib-step__acts">
          <Button size="sm" variant="primary" onClick={() => setSubDialog('plugin-update')}>
            {t('marketplace:mcp.review')}
          </Button>
        </div>
        {subDialog === 'plugin-update' && (
          <PluginUpdateDialog
            plugin={livePlugin}
            open
            onOpenChange={(open) => {
              if (!open) setSubDialog(null)
            }}
          />
        )}
      </div>
    )
  }

  // 8. Native plugin failed
  if (read?.source.kind === 'native') {
    const nativeId = read.source.id
    const nativeRecord = useNativePluginsStore
      .getState()
      .plugins.find((plugin) => plugin.id === nativeId)
    return (
      <div className="mk-ib-step__card">
        {lead}
        <div className="mk-ib-step__acts">
          <Button
            size="sm"
            variant="primary"
            loading={busy}
            icon={<Icon icon={RefreshIcon} size={14} />}
            onClick={() => {
              setBusy(true)
              void window.kettu.nativePlugins
                .restart(nativeId)
                .then(() => {
                  if (nativeRecord) {
                    toast(
                      t('marketplace:nativePlugins.toast.restarted', { name: occ.name }),
                      undefined,
                      { tone: 'success' },
                    )
                  }
                })
                .catch((err) =>
                  toast(
                    t('marketplace:nativePlugins.toast.failed', { error: errorMessage(err) }),
                    undefined,
                    { tone: 'warning' },
                  ),
                )
                .finally(() => setBusy(false))
            }}
          >
            {t('marketplace:nativePlugins.restart')}
          </Button>
        </div>
      </div>
    )
  }

  // 9. Workflow update review or approval
  if (liveWorkflowEntry) {
    const needsApproval =
      awaitsApproval(liveWorkflowEntry) && liveWorkflowEntry.problems.length === 0
    const isUpdateReview =
      !needsApproval &&
      liveWorkflowEntry.problems.length === 0 &&
      scope.useMarketplaceStore.getState().workflowUpdateRisks[liveWorkflowEntry.id] === 'review'

    const handleApprove = async () => {
      if (!liveWorkflowEntry.hash) return
      setBusy(true)
      try {
        await scope.request('workflows.approve', {
          workflowId: liveWorkflowEntry.id,
          hash: liveWorkflowEntry.hash,
        })
        await retryWorkflows(scope)
        onResolved()
      } catch (err) {
        toast(errorMessage(err), undefined, { tone: 'warning' })
      } finally {
        setBusy(false)
      }
    }

    const handleInspectUpdate = async () => {
      setBusy(true)
      try {
        const inspected = await inspectCommunityWorkflowUpdate(scope, liveWorkflowEntry)
        if ('error' in inspected) {
          toast(
            t('marketplace:toast.updateFailed', {
              name: occ.name,
              error: inspected.error,
            }),
            undefined,
            { tone: 'warning' },
          )
        } else {
          setSubDialog({ workflow: inspected })
        }
      } finally {
        setBusy(false)
      }
    }

    return (
      <div className="mk-ib-step__card">
        {lead}
        <div className="mk-ib-step__acts">
          {needsApproval && liveWorkflowEntry.hash && (
            <Button
              size="sm"
              variant="primary"
              loading={busy}
              icon={<Icon icon={Shield01Icon} size={14} />}
              onClick={() => void handleApprove()}
            >
              {t('marketplace:workflow.approval.approve')}
            </Button>
          )}
          {isUpdateReview && (
            <Button
              size="sm"
              variant="primary"
              loading={busy}
              onClick={() => void handleInspectUpdate()}
            >
              {t('marketplace:mcp.review')}
            </Button>
          )}
          {read && (
            <Button
              size="sm"
              variant={needsApproval || isUpdateReview ? 'ghost' : 'primary'}
              icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
              onClick={() => {
                onNavigateAway()
                openThing(read)
              }}
            >
              {t('marketplace:inbox.step.openPage')}
            </Button>
          )}
        </div>
        {subDialog && typeof subDialog === 'object' && 'workflow' in subDialog && (
          <WorkflowUpdateReviewDialog
            inspected={subDialog.workflow}
            open
            onOpenChange={(open) => {
              if (!open) setSubDialog(null)
            }}
            onApproved={onResolved}
          />
        )}
      </div>
    )
  }

  // 10. Theme load failure or generic fallback (e.g. crashed plugin)
  return (
    <div className="mk-ib-step__card">
      {lead}
      <div className="mk-ib-step__note">
        <Icon icon={Alert02Icon} size={14} />
        <span>
          {attention?.note ?? t('marketplace:computers.needs.reviewNote', { lng: currentLocale() })}
        </span>
      </div>
      <div className="mk-ib-step__acts">
        {occ.kind === 'themes' ? (
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              onNavigateAway()
              setMarketplaceSubtab('themes')
            }}
          >
            {t('marketplace:mcp.review')}
          </Button>
        ) : read ? (
          <Button
            size="sm"
            variant="primary"
            icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
            onClick={() => {
              onNavigateAway()
              openThing(read)
            }}
          >
            {t('marketplace:inbox.step.openPage')}
          </Button>
        ) : null}
      </div>
    </div>
  )
}
