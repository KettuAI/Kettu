// A workflow's page: what it is for, its flow, each step with who does it, what it lets agents do,
// and its file; the approval for one the user has not approved, or that changed since, and Update
// for one from the Kettu Marketplace whose listing has a newer version.

import { useInstalledText } from './use-item-text'
import { useEffect, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowReloadHorizontalIcon,
  ArrowRight01Icon,
  CommandLineIcon,
  ComputerIcon,
  Copy01Icon,
  Delete02Icon,
  Flag02Icon,
  MoreHorizontalIcon,
  PencilEdit02Icon,
  PlugSocketIcon,
  Shield01Icon,
  SparklesIcon,
  Tick02Icon,
  UndoIcon,
  Upload04Icon,
  UserCheck01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  LEGACY_OFFICIAL,
  MAX_TASK_STEPS,
  outcomeName,
  stepName,
  workflowParallelMinKettuVersion,
  type ApprovedWorkflow,
  type PendingWorkflowRead,
  type Workflow,
  type WireWorkflowEntry,
  type WorkflowProblem,
  type WorkflowStep,
  type StepPick,
} from '@shared/workflow'
import { diffWorkflows } from '@shared/workflow-diff'
import type { AgentId } from '@shared/thread'
import { ApprovalCard } from '@renderer/components/affect/approval-card'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { EmptyNote } from '@renderer/components/ui/empty'
import { IconAction, SettingSwitch } from '@renderer/features/settings/controls'
import { openHostSettingsRow } from '@renderer/features/settings/host-sections'
import { PlaceAction } from '@renderer/features/settings/places'
import {
  useCloudOffHere,
  useMarketplaceCatalogOffHere,
} from '@renderer/features/settings/use-cloud-off-here'
import { useStepSpeedName } from '@renderer/features/session/new-session/step-speed-name'
import { StepSpeedNote } from '@renderer/features/session/new-session/step-speed-note'
import { Diff } from '@renderer/features/session/markdown'
import { ModelWords } from '@renderer/features/agents/model-words'
import { AgentMenu } from '@renderer/features/session/new-session/agent-menu'
import { basename, fullTime, mediumAgo } from '@renderer/lib/format'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { optionsOn, picksOf, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { pickNames } from '@renderer/features/session/new-session/workflow-picks'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentName } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { useOtherHosts } from '@renderer/stores/hosts'
import { usePluginNames } from '@renderer/stores/plugin-names'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  openMarketplace,
  openSession,
  openWorkflowEditor,
  type MarketplaceTab,
} from '@renderer/stores/view'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { compareVersions } from '@shared/market-publish'
import { settledVersion } from '@shared/marketplace-updates'
import { cleanItemCopy } from '@shared/marketplace-item'
import { ConfirmDialog } from './dialogs'
import { checkCommunityListingUpdate } from './detail-update-check'
import { useChoosableAgents } from './hooks'
import { backLabelForTab } from './item-page-model'
import { catalogServers, homeShort, itemKey, parentPath } from './model'
import { ExternalLink, ListingFrame, ListingSkeleton } from './parts'
import { PublisherField } from './market-card'
import { openPublishFolder } from './publish-flow'
import { ReportDialog } from './report-dialog'
import { KettuMark, KindTag } from './rows'
import { useInstalledLine } from './share-hooks'
import { SourceCopyLink } from './share-link'
import {
  awaitsApproval,
  backArrowsOf,
  choosesVersion,
  flowLine,
  githubPage,
  githubRepo,
  kettuPublisher,
  listingOrigin,
  missingTools,
  outcomeTarget,
  pinOf,
  pinValues,
  runsSteps,
  workflowGroup,
  workflowName,
  workflowState,
  workflowTools,
  waitsForYou,
} from './workflow-model'
import {
  approveWorkflowVersion,
  duplicateWorkflow,
  keepMyWorkflow,
  retryWorkflows,
  setWorkflowEnabled,
  useWorkflowStanding,
  useWorkflows,
} from './workflow-actions'
import { FlowChart } from './workflow-flow'
import { WorkflowByline, WorkflowRow, WorkflowStateBadge, WorkflowUpdateButton } from './workflows'
import { workflowSubject } from './tile-art'
import { ItemTile } from './tiles'
import { FromPluginOrigin } from './plugin-ui'

/** Other workflows of its group shown under a page. */
const RELATED = 4

export function WorkflowListing({
  id,
  tab,
  back,
}: {
  id: string
  tab: MarketplaceTab
  back: () => void
}) {
  const { t, i18n } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const { entries, loaded, error } = useWorkflows()
  const entry = entries.find((e) => e.id === id) ?? null
  const texts = useInstalledText()
  const locale = i18n.language
  const [duplicating, setDuplicating] = useState(false)
  const [toggling, setToggling] = useState(false)

  const backLabel = backLabelForTab(tab, t)

  if (!entry) {
    return (
      <ListingFrame back={back} label={backLabel}>
        {!loaded ? (
          <ListingSkeleton />
        ) : (
          <EmptyNote
            title={error ? t('workflow.readFailedTitle') : t('workflow.missingTitle')}
            text={error ? t('workflow.readFailed', { error }) : t('workflow.missingText')}
          >
            <Button
              size="md"
              variant="secondary"
              onClick={error ? () => void retryWorkflows(scope) : back}
            >
              {error ? t('common:actions.retry') : t('listing.backToDirectory')}
            </Button>
          </EmptyNote>
        )}
      </ListingFrame>
    )
  }

  const workflow = entry.workflow
  const state = workflowState(entry)
  const listed = listingOrigin(entry)
  const kettu = kettuPublisher(entry)
  const text = texts.workflow(entry)
  const { name } = text
  const description = cleanItemCopy(text.description)
  const related = entries
    .filter((e) => e.id !== entry.id && workflowGroup(e) === workflowGroup(entry))
    .slice(0, RELATED)
  return (
    <ListingFrame back={back} label={backLabel} crumb={name} rise>
      <header className="k-mkt-head">
        <ItemTile subject={workflowSubject(entry)} size="big" />
        <span className="k-mkt-head__title">
          <span className="k-mkt-head__name">
            <h1>{name}</h1>
            <KindTag kind="workflow" />
          </span>
          <span className="k-mkt-head__pub">
            {kettu ? (
              <PublisherField name="Kettu" verified size={14} />
            ) : listed ? (
              <PublisherField name={`@${listed.handle}`} verified={false} size={14} />
            ) : (
              <>
                {t('workflow.yours')}
                <span className="k-mkt-head__trust">
                  <WorkflowByline entry={entry} />
                </span>
              </>
            )}
          </span>
          {workflow && <span className="k-mkt-head__line">{flowLine(workflow, locale)}</span>}
          <WorkflowUpdateLine entry={entry} />
        </span>
        <span className="k-mkt-head__act">
          <HeadUpdate entry={entry} name={name} tab={tab} />
          {entry.source === LEGACY_OFFICIAL ||
          entry.origin?.kind === 'community' ||
          entry.origin?.kind === 'github' ||
          entry.origin?.kind === 'plugin' ? (
            <Button
              size="md"
              variant="secondary"
              loading={duplicating}
              icon={<Icon icon={Copy01Icon} size={14} />}
              onClick={() => {
                if (duplicating) return
                setDuplicating(true)
                void duplicateWorkflow(scope, entry, openWorkflowEditor).finally(() =>
                  setDuplicating(false),
                )
              }}
            >
              {t('workflow.duplicateAndEdit')}
            </Button>
          ) : (
            <Button
              size="md"
              variant="secondary"
              icon={<Icon icon={PencilEdit02Icon} size={14} />}
              onClick={() => openWorkflowEditor(entry.id, scope.hostId)}
            >
              {t('workflow.editButton')}
            </Button>
          )}
          <SettingSwitch
            label={t('listing.switch', { name })}
            checked={entry.enabled !== false}
            disabled={toggling}
            onChange={(next) => {
              setToggling(true)
              void setWorkflowEnabled(scope, entry.id, next).finally(() => setToggling(false))
            }}
          />
          {state === 'ready' ? (
            <span className="k-mkt-head__on">
              <Icon icon={Tick02Icon} size={14} />
              {t('listing.installed')}
            </span>
          ) : (
            <WorkflowStateBadge state={state} />
          )}
          <SourceCopyLink
            listingId={listed?.listingId ?? null}
            minKettuVersion={workflowParallelMinKettuVersion(workflow)}
          />
          <WorkflowMenu entry={entry} name={name} onRemoved={back} />
        </span>
      </header>

      {entry.problems.length > 0 && (
        <Problems workflow={entry.workflow} problems={entry.problems} />
      )}
      {choosesVersion(entry) || (workflow && !awaitsApproval(entry) && entry.pending) ? (
        <VersionApproval entry={entry} name={name} onLater={back} />
      ) : (
        workflow && awaitsApproval(entry) && <Approval entry={entry} name={name} onRemoved={back} />
      )}

      <Facts entry={entry} />

      <div className="k-mkt-body">
        <div className="k-mkt-body__main">
          {description && <p className="k-mkt-about">{description}</p>}
          {workflow && <Flow workflow={workflow} pins={entry.pins} />}
          {workflow && <Steps entry={entry} workflow={workflow} />}
          {workflow && <Needs workflow={workflow} pending={awaitsApproval(entry)} />}
          {!(workflow && awaitsApproval(entry)) && <FileSection entry={entry} open={!workflow} />}
        </div>
        <Side entry={entry} workflow={workflow} />
      </div>

      {related.length > 0 && (
        <section className="ui-as-int-section">
          <h2 className="ui-as-int-section__title">
            {t(`workflow.related.${workflowGroup(entry)}`)}
          </h2>
          <div className="ui-as-int-grid">
            {related.map((other) => (
              <WorkflowRow key={other.id} entry={other} tab={tab} />
            ))}
          </div>
        </section>
      )}
    </ListingFrame>
  )
}

/** The version installed and the newer one its listing has; nothing while it is current. */
function WorkflowUpdateLine({ entry }: { entry: WireWorkflowEntry }) {
  const { update } = useWorkflowStanding(entry)
  const line = useInstalledLine()(settledVersion(entry), update)
  return update && line ? <span className="k-mkt-head__line">{line}</span> : null
}

/**
 * Approve new version, while the listing has a newer version than the one waiting here: it is
 * fetched beside the approved one, and the card under the header compares the two.
 */
function HeadUpdate({
  entry,
  name,
  tab,
}: {
  entry: WireWorkflowEntry
  name: string
  tab: MarketplaceTab
}) {
  const { update } = useWorkflowStanding(entry)
  const waiting = entry.pending?.version ?? null
  if (!update || (waiting && compareVersions(update, waiting) <= 0)) return null
  return <WorkflowUpdateButton entry={entry} name={name} tab={tab} stay />
}

/** Check for updates (Marketplace or GitHub), publish, and remove on a user's workflow. */
function WorkflowMenu({
  entry,
  name,
  onRemoved,
}: {
  entry: WireWorkflowEntry
  name: string
  onRemoved: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const cloudOff = useCloudOffHere()
  const catalogOff = useMarketplaceCatalogOffHere()
  const [removing, setRemoving] = useState(false)
  const [checking, setChecking] = useState(false)
  // An older host's own workflows are neither removed nor updated.
  if (entry.source === LEGACY_OFFICIAL) return null
  // A plugin's workflow leaves with the plugin; the host refuses to remove it alone.
  if (entry.origin?.kind === 'plugin') return <FromPluginOrigin origin={entry.origin} />
  const canPublish =
    !isWeb && !cloudOff && Boolean(entry.file) && entry.origin?.kind !== 'community'
  const check = async () => {
    if (checking) return
    if (entry.origin?.kind === 'community') {
      setChecking(true)
      try {
        await checkCommunityListingUpdate({
          scope,
          listingId: entry.origin.listingId,
          installedVersion: settledVersion(entry) ?? entry.origin.version,
          name,
          cloudOff: catalogOff,
        })
      } finally {
        setChecking(false)
      }
      return
    }
    if (entry.origin?.kind === 'github') {
      setChecking(true)
      try {
        const { changed, entry: now } = await scope.request('workflows.update', {
          workflowId: entry.id,
        })
        await retryWorkflows(scope)
        toast(
          choosesVersion(now)
            ? t('workflow.update.edited', { name })
            : changed || now.pending
              ? t('workflow.update.changed', { name })
              : now.kept
                ? t('workflow.update.kept', { name })
                : t('workflow.update.same', { name }),
        )
      } catch (error) {
        toast(t('workflow.update.failed', { name, error: errorMessage(error) }), undefined, {
          tone: 'warning',
        })
      } finally {
        setChecking(false)
      }
      return
    }
    toast(t('updates.notFromMarketplace'))
  }
  return (
    <>
      <Dropdown
        align="end"
        items={[
          {
            label: checking ? t('updates.checking') : t('updates.check'),
            icon: ArrowReloadHorizontalIcon,
            disabled: checking,
            onSelect: () => void check(),
          },
          ...(canPublish
            ? [
                {
                  label: t('v2.publishHere'),
                  icon: Upload04Icon,
                  onSelect: () =>
                    openPublishFolder({ path: parentPath(entry.file!), draftId: null }),
                },
              ]
            : []),
          {
            label: t('workflow.remove.menu'),
            icon: Delete02Icon,
            danger: true,
            divider: true,
            onSelect: () => setRemoving(true),
          },
        ]}
        trigger={({ open, toggle }) => (
          <button
            type="button"
            className="k-mkt-icon-btn"
            aria-label={t('listing.more', { name })}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={toggle}
          >
            <Icon icon={MoreHorizontalIcon} size={16} />
          </button>
        )}
      />
      <RemoveDialog
        entry={entry}
        name={name}
        open={removing}
        onOpenChange={setRemoving}
        onRemoved={onRemoved}
      />
    </>
  )
}

function RemoveDialog({
  entry,
  name,
  open,
  onOpenChange,
  onRemoved,
}: {
  entry: WireWorkflowEntry
  name: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onRemoved: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('workflow.remove.title', { name })}
      body={t('workflow.remove.body')}
      confirm={t('workflow.remove.confirm')}
      action={async () => {
        await scope.request('workflows.remove', { workflowId: entry.id })
        onRemoved()
        await retryWorkflows(scope)
      }}
    />
  )
}

/** The file as the host read it, the hash an approval names with it, and what was approved before a change. */
interface ReadFile {
  text: string | null
  hash: string
  approved: ApprovedWorkflow | null
  pending: PendingWorkflowRead | null
}

/** Reads the workflow's file; again when `key` changes, as the library says the file did. */
function useWorkflowFile(workflowId: string, key: string, enabled = true) {
  const scope = useHostScope()
  const [read, setRead] = useState<ReadFile | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!enabled) return
    let live = true
    scope
      .request('workflows.read', { workflowId })
      .then((result) => {
        if (!live) return
        setRead({
          text: result.text,
          hash: result.entry.hash,
          approved: result.approved ?? null,
          pending: result.pending ?? null,
        })
        setError(null)
      })
      .catch((failure: unknown) => {
        if (live) setError(errorMessage(failure))
      })
    return () => {
      live = false
    }
  }, [scope, workflowId, key, enabled, attempt])
  return { read, error, retry: () => setAttempt((n) => n + 1) }
}

/** When a changed workflow was last approved and when its file changed. */
function ChangedTimes({
  approvedAt,
  changedAt,
}: {
  approvedAt: number | null
  changedAt: number | null
}) {
  const { t } = useTranslation('marketplace')
  if (approvedAt === null && changedAt === null) return null
  return (
    <span className="k-workflow-approve__times">
      {approvedAt !== null && (
        <time dateTime={new Date(approvedAt).toISOString()} title={fullTime(approvedAt)}>
          {t('workflow.approval.approvedAt', { time: mediumAgo(approvedAt) })}
        </time>
      )}
      {approvedAt !== null && changedAt !== null && <span aria-hidden>·</span>}
      {changedAt !== null && (
        <time dateTime={new Date(changedAt).toISOString()} title={fullTime(changedAt)}>
          {t('workflow.approval.changedAt', { time: mediumAgo(changedAt) })}
        </time>
      )}
    </span>
  )
}

function WorkflowDiff({
  entry,
  oldText,
  newText,
}: {
  entry: WireWorkflowEntry
  oldText: string
  newText: string
}) {
  const path = entry.file ? basename(entry.file) : `${entry.id}.yaml`
  return (
    <div className="k-workflow-approve__diff" data-selectable="">
      <Diff path={path} oldText={oldText} newText={newText} />
    </div>
  )
}

/**
 * Structured security & local pin-preservation summary shown above the raw YAML diff when
 * an already-approved workflow changes (e.g. Marketplace or GitHub upgrade).
 */
function SecurityDiffSummary({
  prev,
  next,
  pins,
}: {
  prev: Workflow | null
  next: Workflow | null
  pins: Record<string, StepPick>
}) {
  const { t } = useTranslation('marketplace')
  if (!next) return null
  const diff = diffWorkflows(prev, next, pins)
  const hasStepsDelta =
    diff.stepsAdded.length > 0 || diff.stepsRemoved.length > 0 || diff.stepsModified.length > 0
  const hasToolsAdded = diff.toolsAdded.mcp.length > 0 || diff.toolsAdded.skills.length > 0
  const hasPinInfo = diff.pinsKept.length > 0 || diff.pinsDropped.length > 0
  if (!diff.hasBaseline && !hasPinInfo) return null

  return (
    <div
      className="k-workflow-diff-summary"
      role="region"
      aria-label={t('workflow.approval.diffSummaryLabel')}
    >
      <div className="k-workflow-diff-summary__badges">
        {diff.hasBaseline && (
          <>
            {diff.stepsAdded.length > 0 && (
              <span className="k-workflow-diff-pill" data-tone="success">
                {t('workflow.approval.diffStepsAdded', { count: diff.stepsAdded.length })}
              </span>
            )}
            {diff.stepsRemoved.length > 0 && (
              <span className="k-workflow-diff-pill" data-tone="danger">
                {t('workflow.approval.diffStepsRemoved', { count: diff.stepsRemoved.length })}
              </span>
            )}
            {diff.stepsModified.length > 0 && (
              <span className="k-workflow-diff-pill" data-tone="neutral">
                {t('workflow.approval.diffStepsModified', { count: diff.stepsModified.length })}
              </span>
            )}
            {diff.riskFlags.includes('prompt_changed') && (
              <span className="k-workflow-diff-pill" data-tone="warn">
                {t('workflow.version.promptChanged')}
              </span>
            )}
            {!hasStepsDelta && diff.metaChanged.length > 0 && (
              <span className="k-workflow-diff-pill" data-tone="neutral">
                {t('workflow.approval.diffMetaOnly')}
              </span>
            )}
            {hasToolsAdded ? (
              <span className="k-workflow-diff-pill" data-tone="warn">
                <Icon icon={Alert02Icon} size={11} />
                {t('workflow.approval.diffNewTools', {
                  tools: [...diff.toolsAdded.mcp, ...diff.toolsAdded.skills].join(', '),
                })}
              </span>
            ) : (
              <span className="k-workflow-diff-pill" data-tone="success">
                <Icon icon={Shield01Icon} size={11} />
                {t('workflow.approval.diffNoNewTools')}
              </span>
            )}
            {diff.riskFlags.includes('review_gate_removed') && (
              <span className="k-workflow-diff-pill" data-tone="warn">
                <Icon icon={Alert02Icon} size={11} />
                {t('workflow.approval.diffReviewGateRemoved')}
              </span>
            )}
            {diff.riskFlags.includes('remote_host_changed') && (
              <span className="k-workflow-diff-pill" data-tone="warn">
                <Icon icon={ComputerIcon} size={11} />
                {t('workflow.approval.diffRemoteHostChanged')}
              </span>
            )}
          </>
        )}

        {diff.pinsKept.length > 0 && (
          <span className="k-workflow-diff-pill" data-tone="success">
            <Icon icon={Tick02Icon} size={11} />
            {t('workflow.approval.diffPinsKept', { count: diff.pinsKept.length })}
          </span>
        )}
        {diff.pinsDropped.length > 0 && (
          <span className="k-workflow-diff-pill" data-tone="warn">
            <Icon icon={Alert02Icon} size={11} />
            {t('workflow.approval.diffPinsDropped', {
              count: diff.pinsDropped.length,
              steps: diff.pinsDropped.join(', '),
            })}
          </span>
        )}
      </div>

      {diff.hasBaseline && hasStepsDelta && (
        <ul className="k-workflow-diff-summary__list">
          {diff.stepsAdded.map((s) => (
            <li key={`add:${s.id}`}>
              <code className="k-mkt-mono">+ {s.id}</code>
              <span>{s.name}</span>
            </li>
          ))}
          {diff.stepsRemoved.map((s) => (
            <li key={`rm:${s.id}`}>
              <code className="k-mkt-mono">- {s.id}</code>
              <span>{s.name}</span>
            </li>
          ))}
          {diff.stepsModified.map((s) => (
            <li key={`mod:${s.id}`}>
              <code className="k-mkt-mono">~ {s.id}</code>
              <span>{s.changes.join(', ')}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * The approval of a workflow the user has not approved, or that changed since: what it is, its file
 * or diff as read, Approve for that very file and Delete.
 */
function Approval({
  entry,
  name,
  onRemoved,
}: {
  entry: WireWorkflowEntry
  name: string
  onRemoved: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const { read, error, retry } = useWorkflowFile(entry.id, entry.hash)
  const [notice, setNotice] = useState<string | null>(null)
  const [removing, setRemoving] = useState(false)
  const [showFull, setShowFull] = useState(false)
  const [seenHash, setSeenHash] = useState(entry.hash)
  if (seenHash !== entry.hash) {
    setSeenHash(entry.hash)
    setShowFull(false)
  }
  const origin = entry.origin
  const session = useSessionsStore((s) =>
    origin?.kind === 'agent' ? (s.byId[origin.sessionId] ?? null) : null,
  )

  const approve = async () => {
    setNotice(null)
    if (!read) {
      setNotice(t('workflow.approval.notRead'))
      throw new Error('not read')
    }
    try {
      await scope.request('workflows.approve', { workflowId: entry.id, hash: read.hash })
      await retryWorkflows(scope)
    } catch (failure) {
      // The file changed since it was shown: read it again, so what is approved is what is seen.
      if (errorCode(failure) === 'conflict') {
        setNotice(t('workflow.approval.changedWhileShown'))
        await retryWorkflows(scope)
        retry()
      } else {
        setNotice(t('workflow.approval.failed', { error: errorMessage(failure) }))
      }
      throw failure
    }
  }

  const title =
    entry.approval === 'changed'
      ? t('workflow.approval.changedTitle')
      : entry.source === 'agent'
        ? t('workflow.approval.agentTitle')
        : t('workflow.approval.title')
  const description: ReactNode =
    entry.approval === 'changed' ? (
      t('workflow.approval.changedText')
    ) : origin?.kind === 'agent' ? (
      <>
        {session ? (
          <>
            {t('workflow.approval.agentInBefore', {
              agent: agentName(origin.agentId, scope.hostId),
            })}
            <button
              type="button"
              className="k-mkt-link"
              onClick={() => openSession(session.id, session.projectPath)}
            >
              {session.title || t('workflow.approval.untitled')}
            </button>
            {t('workflow.approval.agentInAfter')}
          </>
        ) : (
          t('workflow.approval.agentText', { agent: agentName(origin.agentId, scope.hostId) })
        )}{' '}
        {t('workflow.approval.check')}
      </>
    ) : origin?.kind === 'community' ? (
      `${t('workflow.approval.communityText', { publisher: origin.handle, version: origin.version })} ${t('workflow.approval.check')}`
    ) : origin?.kind === 'github' ? (
      `${t('workflow.approval.githubText', { repo: githubRepo(origin.url) ?? 'GitHub' })} ${t('workflow.approval.check')}`
    ) : origin?.kind === 'file' ? (
      `${t('workflow.approval.fileText', { file: origin.name })} ${t('workflow.approval.check')}`
    ) : (
      `${t('workflow.approval.userText')} ${t('workflow.approval.check')}`
    )

  const missing = missingTools(entry)
  const approvedAt = read?.approved?.approvedAt ?? entry.approvedAt ?? null
  const changedAt = read?.approved?.changedAt ?? entry.changedAt ?? null
  const hasTimes = entry.approval === 'changed' && (approvedAt !== null || changedAt !== null)
  const hasDiff = entry.approval === 'changed' && read?.approved?.text != null && read.text !== null
  const showingDiff = hasDiff && !showFull
  return (
    <div className="k-workflow-approve">
      <ApprovalCard
        title={title}
        description={
          missing.length > 0 ? (
            <>
              {description} {t('workflow.approval.missingTools', { tools: missing.join(', ') })}
            </>
          ) : (
            description
          )
        }
        icon={<Icon icon={UserCheck01Icon} size={16} />}
        status="pending"
        allowAlways={false}
        shortcuts={false}
        approveLabel={t('workflow.approval.approve')}
        denyLabel={t('workflow.approval.delete')}
        onApprove={approve}
        onDeny={() => setRemoving(true)}
        preview={
          <div className="k-workflow-approve__file">
            <span className="k-workflow-approve__head">
              <b>{showingDiff ? t('workflow.approval.changesTitle') : t('workflow.file.title')}</b>
              <small>
                {hasTimes ? (
                  <ChangedTimes approvedAt={approvedAt} changedAt={changedAt} />
                ) : (
                  t('workflow.approval.fileNote')
                )}
              </small>
              {hasDiff && (
                <button
                  type="button"
                  className="k-mkt-link k-workflow-approve__toggle"
                  onClick={() => setShowFull((full) => !full)}
                >
                  {showFull
                    ? t('workflow.approval.showChanges')
                    : t('workflow.approval.showFullFile')}
                </button>
              )}
            </span>
            {error ? (
              <p className="k-mkt-error" role="alert">
                {t('workflow.file.failed', { error })}{' '}
                <button type="button" className="k-mkt-link" onClick={retry}>
                  {t('common:actions.retry')}
                </button>
              </p>
            ) : read ? (
              showingDiff ? (
                <>
                  {read.approved?.workflow && entry.workflow && (
                    <FlowCompare before={read.approved.workflow} after={entry.workflow} />
                  )}
                  <SecurityDiffSummary
                    prev={read.approved?.workflow ?? null}
                    next={entry.workflow}
                    pins={entry.pins}
                  />
                  <WorkflowDiff entry={entry} oldText={read.approved!.text!} newText={read.text!} />
                </>
              ) : (
                <FileText text={read.text} />
              )
            ) : (
              <Skeleton className="k-workflow-file__skeleton" />
            )}
          </div>
        }
      />
      {notice && (
        <p className="k-workflow-approve__notice" role="alert">
          {notice}
        </p>
      )}
      <RemoveDialog
        entry={entry}
        name={name}
        open={removing}
        onOpenChange={setRemoving}
        onRemoved={onRemoved}
      />
    </div>
  )
}

/** The approved flow and the new one side by side, so what changes is seen before approving it. */
function FlowCompare({
  before,
  after,
  beforeLabel,
  afterLabel,
}: {
  before: Workflow
  after: Workflow
  beforeLabel?: string
  afterLabel?: string
}) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="k-workflow-compare">
      <section aria-label={beforeLabel ?? t('workflow.version.inUse')}>
        <b>{beforeLabel ?? t('workflow.version.inUse')}</b>
        <FlowChart workflow={before} />
      </section>
      <section aria-label={afterLabel ?? t('workflow.version.new')}>
        <b>{afterLabel ?? t('workflow.version.new')}</b>
        <FlowChart workflow={after} />
      </section>
    </div>
  )
}

/**
 * A new version waiting beside the approved one: both flow charts, what changed in steps, prompts,
 * tools and the steps that wait for the user, and Approve new version for that very file. Tasks
 * keep running the approved version until then. Over a file the user may have edited, they take the
 * new version or keep theirs.
 */
function VersionApproval({
  entry,
  name,
  onLater,
}: {
  entry: WireWorkflowEntry
  name: string
  onLater: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const waiting = entry.pending!
  const { read, error, retry } = useWorkflowFile(entry.id, `${entry.hash}:${waiting.hash}`)
  const [notice, setNotice] = useState<string | null>(null)
  const choosing = choosesVersion(entry)
  const [showFile, setShowFile] = useState(choosing)
  const [keeping, setKeeping] = useState(false)
  const pending = read?.pending && read.pending.hash === waiting.hash ? read.pending : null
  const problems = pending?.problems ?? []
  const from = listingOrigin(entry)?.version ?? null
  const inUse = choosing
    ? t('workflow.version.yours')
    : from
      ? t('workflow.version.inUseNamed', { version: from })
      : undefined
  const next = waiting.version
    ? t('workflow.version.newNamed', { version: waiting.version })
    : undefined

  const failed = async (
    failure: unknown,
    message: 'workflow.approval.failed' | 'workflow.version.keepFailed',
  ) => {
    if (errorCode(failure) === 'conflict') {
      setNotice(t('workflow.approval.changedWhileShown'))
      await retryWorkflows(scope)
      retry()
    } else {
      setNotice(t(message, { error: errorMessage(failure) }))
    }
  }

  const approve = async () => {
    setNotice(null)
    if (!pending?.workflow) {
      setNotice(t('workflow.approval.notRead'))
      throw new Error('not read')
    }
    try {
      await approveWorkflowVersion(scope, entry, pending.hash, name)
    } catch (failure) {
      await failed(failure, 'workflow.approval.failed')
      throw failure
    }
  }

  const keep = async () => {
    if (keeping) return
    setNotice(null)
    setKeeping(true)
    try {
      await keepMyWorkflow(scope, entry, waiting.hash, name)
    } catch (failure) {
      await failed(failure, 'workflow.version.keepFailed')
    } finally {
      setKeeping(false)
    }
  }

  return (
    <div className="k-workflow-approve" data-version="">
      <ApprovalCard
        title={
          choosing
            ? t(waiting.edited ? 'workflow.version.editedTitle' : 'workflow.version.mayEditedTitle')
            : waiting.version
              ? t('workflow.version.titleNamed', { version: waiting.version })
              : t('workflow.version.title')
        }
        description={
          choosing
            ? t(
                awaitsApproval(entry)
                  ? 'workflow.version.editedTextUnapproved'
                  : 'workflow.version.editedText',
              )
            : from
              ? t('workflow.version.textNamed', { version: from })
              : t('workflow.version.text')
        }
        icon={<Icon icon={UserCheck01Icon} size={16} />}
        status="pending"
        allowAlways={false}
        shortcuts={false}
        note={
          choosing ? (
            t('workflow.version.useNewNote')
          ) : waiting.edited === false ? undefined : (
            <span className="k-workflow-approve__replaces">
              {t(
                waiting.edited
                  ? 'workflow.version.replacesEdits'
                  : 'workflow.version.mayReplaceEdits',
              )}
            </span>
          )
        }
        approveLabel={t(choosing ? 'workflow.version.useNew' : 'workflow.version.approveNew')}
        denyLabel={t('workflow.version.later')}
        approveDisabled={!pending?.workflow || problems.length > 0 || keeping}
        {...(choosing && { editLabel: t('workflow.version.keepMine'), onEdit: () => void keep() })}
        onApprove={approve}
        onDeny={onLater}
        preview={
          <div className="k-workflow-approve__file">
            {pending && problems.length > 0 && (
              <Problems workflow={pending.workflow} problems={problems} />
            )}
            {error ? (
              <p className="k-mkt-error" role="alert">
                {t('workflow.file.failed', { error })}{' '}
                <button type="button" className="k-mkt-link" onClick={retry}>
                  {t('common:actions.retry')}
                </button>
              </p>
            ) : !read ? (
              <Skeleton className="k-workflow-file__skeleton" />
            ) : !pending?.workflow || (!entry.workflow && !choosing) ? (
              <p className="k-mkt-section-note">{t('workflow.version.unreadable')}</p>
            ) : (
              <>
                {entry.workflow && (
                  <FlowCompare
                    before={entry.workflow}
                    after={pending.workflow}
                    beforeLabel={inUse}
                    afterLabel={next}
                  />
                )}
                <SecurityDiffSummary
                  prev={entry.workflow}
                  next={pending.workflow}
                  pins={entry.pins}
                />
                <span className="k-workflow-approve__head">
                  <b>{t('workflow.approval.changesTitle')}</b>
                  <button
                    type="button"
                    className="k-mkt-link k-workflow-approve__toggle"
                    onClick={() => setShowFile((open) => !open)}
                  >
                    {showFile ? t('workflow.version.hideFile') : t('workflow.version.showFile')}
                  </button>
                </span>
                {showFile && read.text !== null && (
                  <WorkflowDiff entry={entry} oldText={read.text} newText={pending.text} />
                )}
              </>
            )}
          </div>
        }
      />
      {notice && (
        <p className="k-workflow-approve__notice" role="alert">
          {notice}
        </p>
      )}
    </div>
  )
}

function FileText({ text }: { text: string | null }) {
  const { t } = useTranslation('marketplace')
  if (text === null) return <p className="k-mkt-section-note">{t('workflow.file.gone')}</p>
  return (
    <pre className="k-workflow-file" data-selectable="" tabIndex={0}>
      {text}
    </pre>
  )
}

/** What the file has wrong, each where the host found it. */
function Problems({
  workflow,
  problems,
}: {
  workflow: Workflow | null
  problems: readonly WorkflowProblem[]
}) {
  const { t, i18n } = useTranslation('marketplace')
  const where = (at: string): string | null => {
    if (!at) return null
    const step = /^steps\[(\d+)\]/.exec(at)
    const found = step && workflow?.steps[Number(step[1])]
    return found ? `${at} · ${stepName(workflow!, found.id, i18n.language)}` : at
  }
  const title = workflow
    ? t('workflow.problems.title', { count: problems.length })
    : t('workflow.problems.unreadable')
  return (
    <div className="k-workflow-problems" role="group" aria-label={title}>
      <b>{title}</b>
      <ul>
        {problems.map((problem, i) => (
          <li key={i}>
            {where(problem.at) && <code className="k-mkt-mono">{where(problem.at)}</code>}
            <span data-selectable="">{problem.message}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function Facts({ entry }: { entry: WireWorkflowEntry }) {
  const { t } = useTranslation('marketplace')
  const pluginName = usePluginNames(useHostScope().hostId)
  const agents = useChoosableAgents()
  const workflow = entry.workflow
  const origin = entry.origin
  const yours = workflow ? workflow.steps.filter(waitsForYou).length : 0
  const from =
    entry.source === LEGACY_OFFICIAL
      ? t('community.kettu')
      : origin?.kind === 'community'
        ? t('community.source')
        : origin?.kind === 'github'
          ? (githubRepo(origin.url) ?? 'GitHub')
          : origin?.kind === 'file'
            ? origin.name
            : origin?.kind === 'agent'
              ? t('workflow.from.agent', {
                  agent: pluginName(origin.sessionId) ?? agentName(origin.agentId),
                })
              : t('workflow.from.you')
  const backs = workflow ? workflow.steps.flatMap((step) => backArrowsOf(workflow, step)) : []
  const marks = agents.slice(0, 6).map((agent) => agent.id)
  return (
    <div className="k-mkt-facts k-workflow-facts">
      <span>
        <small>{t('workflow.facts.runBy')}</small>
        <b className="k-mkt-facts__agents">
          {marks.map((agent) => (
            <AgentMark key={agent} agent={agent} size={15} />
          ))}
          <span className="k-mkt-facts__text">{t('listing.everyAgent')}</span>
        </b>
      </span>
      <span>
        <small>{t('listing.facts.source')}</small>
        <b title={from}>{from}</b>
      </span>
      {origin?.kind === 'community' && (
        <span>
          <small>{t('listing.facts.version')}</small>
          <b>{origin.version}</b>
        </span>
      )}
      {entry.addedAt !== null && (
        <span>
          <small>{t('workflow.facts.added')}</small>
          <b>{mediumAgo(entry.addedAt)}</b>
        </span>
      )}
      {workflow && (
        <span>
          <small>{t('workflow.facts.steps')}</small>
          <b>
            {yours > 0
              ? t('workflow.facts.stepsWait', { steps: workflow.steps.length, count: yours })
              : workflow.steps.length}
          </b>
        </span>
      )}
      {workflow && backs.length > 0 && (
        <span>
          <small>{t('workflow.facts.sendBack')}</small>
          <b>{t('workflow.facts.sendBackLimit', { count: workflow.sendBackLimit })}</b>
        </span>
      )}
      {workflow && workflow.parallel !== undefined && workflow.parallel !== MAX_TASK_STEPS && (
        <span>
          <small>{t('workflow.facts.parallel')}</small>
          <b>{t('workflow.facts.parallelLimit', { count: workflow.parallel })}</b>
        </span>
      )}
    </div>
  )
}

/** The flow as a chart, then in words what sends work back and what ends the task early. */
function Flow({ workflow, pins }: { workflow: Workflow; pins: Record<string, StepPick> }) {
  const { t, i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const ends = new Set(workflow.steps.flatMap((step) => step.outcomes.map((o) => o.end)))
  const backs = workflow.steps.flatMap((step) =>
    backArrowsOf(workflow, step).map((outcome) => ({ step, outcome })),
  )
  return (
    <section>
      <h3>{t('workflow.flow.title')}</h3>
      <FlowChart workflow={workflow} pins={pins} />
      {(backs.length > 0 || ends.has('dropped')) && (
        <div className="k-mkt-list k-workflow-flow">
          <ul className="k-workflow-flow__notes">
            {backs.map(({ step, outcome }) => (
              <li key={`${step.id}:${outcome.name}`}>
                {t('workflow.flow.back', {
                  from: stepName(workflow, step.id, locale),
                  outcome: outcomeName(workflow, step.id, outcome.name, locale),
                  to: outcome.to.map((id) => stepName(workflow, id, locale)).join(' + '),
                  count: outcome.limit ?? workflow.sendBackLimit,
                })}
              </li>
            ))}
            {workflow.steps.flatMap((step) =>
              step.outcomes
                .filter((outcome) => outcome.end === 'dropped')
                .map((outcome) => (
                  <li key={`${step.id}:${outcome.name}:end`}>
                    {t('workflow.flow.dropped', {
                      from: stepName(workflow, step.id, locale),
                      outcome: outcomeName(workflow, step.id, outcome.name, locale),
                    })}
                  </li>
                )),
            )}
          </ul>
        </div>
      )}
    </section>
  )
}

/** Each step: what it does and where its outcomes go, the words for whoever picks, who does it. */
function Steps({ entry, workflow }: { entry: WireWorkflowEntry; workflow: Workflow }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  return (
    <section>
      <h3 className="k-workflow-h3">
        {t('workflow.steps.title')}
        <button
          type="button"
          className="k-mkt-link k-workflow-h3__link"
          onClick={() => openHostSettingsRow(hostId, 'workflows', null, 'workflow-auto')}
        >
          {t('workflow.steps.autoAgents')}
        </button>
      </h3>
      <div
        className="k-mkt-list k-workflow-steps"
        role="table"
        aria-label={t('workflow.steps.title')}
      >
        <div className="k-workflow-steps__row" role="row" data-head="">
          <span role="columnheader">{t('workflow.steps.step')}</span>
          <span role="columnheader">{t('workflow.steps.forPicker')}</span>
          <span role="columnheader">{t('workflow.steps.who')}</span>
        </div>
        {workflow.steps.map((step, index) => (
          <StepRow
            key={step.id}
            entry={entry}
            workflow={workflow}
            step={step}
            first={index === 0}
          />
        ))}
      </div>
    </section>
  )
}

function StepRow({
  entry,
  workflow,
  step,
  first,
}: {
  entry: WireWorkflowEntry
  workflow: Workflow
  step: WorkflowStep
  first: boolean
}) {
  const { t, i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const others = useOtherHosts()
  const [open, setOpen] = useState(false)
  const tools = [...step.tools.mcp, ...step.tools.skills]
  const prompt = step.prompt.trim()
  const pin = entry.pins[step.id] ?? null
  const targetHost = pin?.host ?? step.host ?? null
  const targetProject = pin?.project ?? step.project ?? null
  const targetHostLabel = targetHost
    ? (others.find((h) => h.id === targetHost || h.name === targetHost)?.name ?? targetHost)
    : null
  return (
    <div className="k-workflow-steps__row" role="row">
      <span role="cell" className="k-workflow-steps__node">
        <b>
          {stepName(workflow, step.id, locale)}
          {step.youReview && step.by === 'agent' && (
            <span className="k-workflow-you">{t('workflow.youReview')}</span>
          )}
        </b>
        <small className="k-workflow-steps__prompt" data-open={open || undefined}>
          <span data-selectable="">{prompt}</span>
          {prompt.length > 0 && (
            <button
              type="button"
              className="k-mkt-link"
              aria-expanded={open}
              onClick={() => setOpen((o) => !o)}
            >
              {open ? t('workflow.steps.less') : t('workflow.steps.more')}
            </button>
          )}
        </small>
        <ul className="k-workflow-steps__outcomes" aria-label={t('workflow.steps.outcomes')}>
          {step.outcomes.map((outcome) => {
            const target = outcomeTarget(workflow, outcome, locale)
            const back = backArrowsOf(workflow, step).includes(outcome)
            return (
              <li key={outcome.name}>
                <span>{outcomeName(workflow, step.id, outcome.name, locale)}</span>
                <Icon icon={back ? UndoIcon : ArrowRight01Icon} size={12} />
                <span>
                  {target.kind === 'end'
                    ? t(target.end === 'done' ? 'workflow.end.done' : 'workflow.end.dropped')
                    : target.names.join(' + ')}
                </span>
                {back && (
                  <span className="k-workflow-steps__limit">
                    {t('workflow.steps.upTo', { count: outcome.limit ?? workflow.sendBackLimit })}
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      </span>
      <span role="cell" className="k-workflow-steps__cap">
        {step.by === 'you' ? (
          <small>{t('workflow.steps.yourStep')}</small>
        ) : (
          <>
            {first && <small>{t('workflow.steps.first')}</small>}
            {step.reviewOf.length > 0 && (
              <small>
                {t('workflow.steps.reviews', {
                  steps: step.reviewOf.map((id) => stepName(workflow, id, locale)).join(', '),
                })}
              </small>
            )}
            {step.hint && <small>{t('workflow.steps.hint', { hint: step.hint })}</small>}
          </>
        )}
        {(targetHostLabel || targetProject) && (
          <small className="inline-flex items-center gap-1 text-link">
            <Icon icon={ComputerIcon} size={12} />
            <span>
              {targetHostLabel && targetProject
                ? `${targetHostLabel} · ${basename(targetProject)}`
                : targetHostLabel
                  ? t('workflow.steps.onHost', { host: targetHostLabel })
                  : basename(targetProject!)}
            </span>
          </small>
        )}
        {tools.length > 0 && <small>{t('workflow.steps.uses', { tools: tools.join(', ') })}</small>}
      </span>
      <span role="cell" className="k-workflow-steps__who">
        {step.by === 'you' ? (
          <span className="k-workflow-agent">
            <Icon icon={UserCheck01Icon} size={14} />
            {t('workflow.you')}
          </span>
        ) : (
          <StepPin entry={entry} step={step} />
        )}
      </span>
    </div>
  )
}

/** Auto's mark: the violet sparkle. */
function AutoMark() {
  return (
    <span className="k-workflow-auto" aria-hidden>
      <Icon icon={SparklesIcon} size={13} />
    </span>
  )
}

/** A pin as text: the agent's mark, the model and the effort. */
function PinLabel({ pick }: { pick: StepPick }) {
  const { hostId } = useHostScope()
  const others = useOtherHosts()
  const entry = useAgentOptionsStore((s) => optionsOn(s, hostId)[pick.agentId])
  const { providers } = useHostModelProviders(hostId)
  const names = pickNames(entry, pick, providers)
  const levelName = useLevelName()
  const speed = useStepSpeedName(pick, hostId)
  const hostName = pick.host
    ? (others.find((h) => h.id === pick.host || h.name === pick.host)?.name ?? pick.host)
    : null
  return (
    <span
      className="k-workflow-agent"
      title={[agentName(pick.agentId, hostId), names.origin, names.model]
        .filter(Boolean)
        .join(' · ')}
    >
      <AgentMark agent={pick.agentId} size={14} />
      <ModelWords
        origin={names.origin}
        name={names.model ?? agentName(pick.agentId, hostId)}
        className="k-workflow-agent__model"
      />
      {names.effort && (
        <span className="k-workflow-agent__effort">
          {levelName(pick.effort ?? names.effort, names.effort)}
        </span>
      )}
      {speed && <span className="k-workflow-agent__effort">{speed}</span>}
      {hostName && <span className="k-workflow-agent__effort">@{hostName}</span>}
    </span>
  )
}

/**
 * Who does an agent step for every task of this workflow: Auto, or an agent, model and effort the user
 * pinned with the agent menu, whose values are kept here rather than in New session's picks.
 */
function StepPin({ entry, step }: { entry: WireWorkflowEntry; step: WorkflowStep }) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const { hostId } = scope
  const saved = entry.pins[step.id] ?? null
  // What was just chosen, shown until the library says it was kept.
  const [wanted, setWanted] = useState<{ pick: StepPick | null } | null>(null)
  // The last choice; an older computer keeps it without its speed, which the note then explains.
  const [asked, setAsked] = useState<StepPick | null>(null)
  const [seen, setSeen] = useState(saved)
  if (seen !== saved) {
    setSeen(saved)
    setWanted(null)
  }
  const [choosing, setChoosing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pin = wanted ? wanted.pick : saved
  const noted =
    !pin?.serviceTier && asked?.agentId === pin?.agentId && asked?.model === pin?.model
      ? asked
      : pin
  const stepTitle = entry.workflow ? stepName(entry.workflow, step.id, i18n.language) : step.name

  if (awaitsApproval(entry) || !entry.workflow) {
    return (
      <>
        {pin ? (
          <PinLabel pick={pin} />
        ) : (
          <span className="k-workflow-agent">
            <AutoMark />
            {t('workflow.auto')}
          </span>
        )}
        <small>{t('workflow.pin.afterApproval')}</small>
      </>
    )
  }

  const save = async (pick: StepPick | null) => {
    if (pick && !runsSteps(pick.agentId)) {
      setError(t('workflow.pin.notStepAgent'))
      return
    }
    setWanted({ pick })
    setAsked(pick)
    setBusy(true)
    setError(null)
    try {
      await scope.request('workflows.pin', { workflowId: entry.id, stepId: step.id, pick })
    } catch (failure) {
      setWanted(null)
      setError(t('workflow.pin.failed', { error: errorMessage(failure) }))
    } finally {
      setBusy(false)
    }
  }
  const options = (agentId: AgentId) => optionsOn(useAgentOptionsStore.getState(), hostId)[agentId]
  const choose = (agentId: AgentId, model: string | null) => {
    const entryOptions = options(agentId)
    const seed =
      pin && pin.agentId === agentId
        ? pinValues(entryOptions, pin)
        : { ...(picksOf(useAgentOptionsStore.getState(), hostId, agentId) ?? {}) }
    const modelOptionId = entryOptions?.config.find((o) => o.category === 'model')?.id ?? 'model'
    if (model === null) delete seed[modelOptionId]
    else seed[modelOptionId] = model
    void save(pinOf(entryOptions, agentId, seed, model))
  }

  return (
    <>
      <span className="k-workflow-who" data-busy={busy || undefined}>
        {choosing ? (
          <span className="k-workflow-pick">
            <AgentMenu
              only={(status) => runsSteps(status.id)}
              agentId={pin?.agentId ?? null}
              values={pin ? pinValues(options(pin.agentId), pin) : undefined}
              onChoose={choose}
              onValues={(optionId, value) => {
                if (!pin) return
                const entryOptions = options(pin.agentId)
                const next = { ...pinValues(entryOptions, pin), [optionId]: value }
                void save(pinOf(entryOptions, pin.agentId, next, pin.model))
              }}
              hostId={hostId}
              defaultOpen
              onClose={() => setChoosing(false)}
            />
          </span>
        ) : (
          <button
            type="button"
            className="k-workflow-pick k-workflow-pick--button"
            aria-label={
              pin
                ? t('workflow.pin.pinnedLabel', { step: stepTitle })
                : t('workflow.pin.autoLabel', { step: stepTitle })
            }
            aria-haspopup="listbox"
            onClick={() => setChoosing(true)}
          >
            {pin ? (
              <PinLabel pick={pin} />
            ) : (
              <>
                <AutoMark />
                {t('workflow.auto')}
              </>
            )}
            <Icon icon={ArrowDown01Icon} size={12} />
          </button>
        )}
        {pin && (
          <IconAction
            label={t('workflow.pin.backToAuto')}
            icon={SparklesIcon}
            busy={busy}
            onClick={() => void save(null)}
          />
        )}
      </span>
      <StepSpeedNote pick={noted} taskHostId={hostId} className="w-0 min-w-full" />
      {error && (
        <small className="k-mkt-error" role="alert">
          {error}
        </small>
      )}
    </>
  )
}

/** What the workflow lets agents do: work in the task's folder, use tools (with inline install for missing ones), wait for you. */
function Needs({ workflow, pending }: { workflow: Workflow; pending: boolean }) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const { useSettingsStore, useMarketplaceStore } = scope
  const keptMcp = useSettingsStore((s) => s.settings.marketplace.mcp)
  const keptSkills = useSettingsStore((s) => s.settings.marketplace.skills)
  const catalog = useMarketplaceStore((s) => s.catalog)
  const skillsData = useMarketplaceStore((s) => s.skills)
  const locale = i18n.language
  const names = (steps: WorkflowStep[]) =>
    steps.map((s) => stepName(workflow, s.id, locale)).join(', ')
  const agents = workflow.steps.filter((s) => s.by === 'agent')
  const wait = workflow.steps.filter(waitsForYou)
  const { mcp, skills } = workflowTools(workflow)

  const installedMcpNames = new Set(keptMcp.map((s) => s.name.toLowerCase()))
  const installedSkillNames = new Set([
    ...keptSkills.map((s) => s.name.toLowerCase()),
    ...(skillsData?.builtIn ?? []).map((s) => s.name.toLowerCase()),
  ])

  const openMissingMcp = (name: string) => {
    const match = catalogServers(catalog).find(
      (srv) =>
        srv.id.toLowerCase() === name.toLowerCase() ||
        srv.title.toLowerCase() === name.toLowerCase(),
    )
    if (match) {
      openMarketplace({ item: itemKey({ kind: 'mcp', id: match.id }), tab: 'mcp' })
    } else {
      useMarketplaceStore.setState({ query: name })
      openMarketplace({ tab: 'mcp' })
    }
  }

  const openMissingSkill = (name: string) => {
    const match = (skillsData?.catalog ?? []).find(
      (sk) =>
        sk.name.toLowerCase() === name.toLowerCase() || sk.id.toLowerCase() === name.toLowerCase(),
    )
    if (match) {
      openMarketplace({ item: itemKey({ kind: 'skill', id: match.id }), tab: 'skills' })
    } else {
      useMarketplaceStore.setState({ query: name })
      openMarketplace({ tab: 'skills' })
    }
  }

  const hasAny = agents.length > 0 || mcp.length > 0 || skills.length > 0 || wait.length > 0
  if (!hasAny) return null
  return (
    <section>
      <h3>{pending ? t('workflow.needs.titlePending') : t('workflow.needs.title')}</h3>
      <div className="k-mkt-list">
        {agents.length > 0 && (
          <div className="k-mkt-item">
            <Icon icon={CommandLineIcon} size={15} />
            <span>
              <b>{t('workflow.needs.work')}</b>
              <small>{names(agents)}</small>
            </span>
          </div>
        )}
        {mcp.map((toolName) => {
          const hasIt =
            toolName.toLowerCase() === 'kettu' || installedMcpNames.has(toolName.toLowerCase())
          return (
            <div key={`mcp:${toolName}`} className="k-mkt-item k-plug-line">
              <Icon icon={PlugSocketIcon} size={15} />
              <span>
                <b>
                  {toolName}
                  <span className="k-v2-tag" data-tone={hasIt ? 'success' : 'attention'}>
                    {hasIt ? t('listing.installed') : t('workflow.needs.missingBadge')}
                  </span>
                </b>
                <small>{t('kind.mcp')}</small>
              </span>
              {!hasIt && (
                <span className="k-plug-line__end">
                  <Button size="sm" variant="secondary" onClick={() => openMissingMcp(toolName)}>
                    {t('workflow.needs.installDep')}
                  </Button>
                </span>
              )}
            </div>
          )
        })}
        {skills.map((skillName) => {
          const hasIt = installedSkillNames.has(skillName.toLowerCase())
          return (
            <div key={`skill:${skillName}`} className="k-mkt-item k-plug-line">
              <Icon icon={SparklesIcon} size={15} />
              <span>
                <b>
                  {skillName}
                  <span className="k-v2-tag" data-tone={hasIt ? 'success' : 'attention'}>
                    {hasIt ? t('listing.installed') : t('workflow.needs.missingBadge')}
                  </span>
                </b>
                <small>{t('kind.skill')}</small>
              </span>
              {!hasIt && (
                <span className="k-plug-line__end">
                  <Button size="sm" variant="secondary" onClick={() => openMissingSkill(skillName)}>
                    {t('workflow.needs.installDep')}
                  </Button>
                </span>
              )}
            </div>
          )
        })}
        {wait.length > 0 && (
          <div className="k-mkt-item">
            <Icon icon={UserCheck01Icon} size={15} />
            <span>
              <b>{t('workflow.needs.wait')}</b>
              <small>{names(wait)}</small>
            </span>
          </div>
        )}
      </div>
    </section>
  )
}

/** The workflow's file, shown when asked for, or at once when it does not read. */
function FileSection({ entry, open: openAtFirst }: { entry: WireWorkflowEntry; open: boolean }) {
  const { t } = useTranslation(['marketplace', 'common'])
  const [open, setOpen] = useState(openAtFirst)
  const [showFull, setShowFull] = useState(false)
  const [seenHash, setSeenHash] = useState(entry.hash)
  if (seenHash !== entry.hash) {
    setSeenHash(entry.hash)
    setShowFull(false)
  }
  const { read, error, retry } = useWorkflowFile(entry.id, entry.hash, open)
  const approvedAt = read?.approved?.approvedAt ?? entry.approvedAt ?? null
  const changedAt = read?.approved?.changedAt ?? entry.changedAt ?? null
  const hasTimes = entry.approval === 'changed' && (approvedAt !== null || changedAt !== null)
  const hasDiff = entry.approval === 'changed' && read?.approved?.text != null && read.text !== null
  const showingDiff = hasDiff && !showFull
  return (
    <section>
      <h3 className="k-workflow-h3">
        {showingDiff ? t('workflow.approval.changesTitle') : t('workflow.file.title')}
        <button
          type="button"
          className="k-mkt-link k-workflow-h3__link"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          {open ? t('workflow.file.hide') : t('workflow.file.show')}
        </button>
      </h3>
      {open &&
        (error ? (
          <p className="k-mkt-error" role="alert">
            {t('workflow.file.failed', { error })}{' '}
            <button type="button" className="k-mkt-link" onClick={retry}>
              {t('common:actions.retry')}
            </button>
          </p>
        ) : read ? (
          <div className="k-workflow-approve__file">
            {(hasTimes || hasDiff) && (
              <span className="k-workflow-approve__head">
                {hasTimes && (
                  <small>
                    <ChangedTimes approvedAt={approvedAt} changedAt={changedAt} />
                  </small>
                )}
                {hasDiff && (
                  <button
                    type="button"
                    className="k-mkt-link k-workflow-approve__toggle"
                    onClick={() => setShowFull((full) => !full)}
                  >
                    {showFull
                      ? t('workflow.approval.showChanges')
                      : t('workflow.approval.showFullFile')}
                  </button>
                )}
              </span>
            )}
            {showingDiff ? (
              <WorkflowDiff entry={entry} oldText={read.approved!.text!} newText={read.text!} />
            ) : (
              <FileText text={read.text} />
            )}
          </div>
        ) : (
          <Skeleton className="k-workflow-file__skeleton" />
        ))}
    </section>
  )
}

function Side({ entry, workflow }: { entry: WireWorkflowEntry; workflow: Workflow | null }) {
  const { t, i18n } = useTranslation('marketplace')
  const [reporting, setReporting] = useState(false)
  const origin = entry.origin
  const kettu = kettuPublisher(entry)
  const tools = workflow ? workflowTools(workflow) : null
  const session = useSessionsStore((s) =>
    origin?.kind === 'agent' ? (s.byId[origin.sessionId] ?? null) : null,
  )
  const pluginName = usePluginNames(useHostScope().hostId)
  const none = t('workflow.side.none')
  return (
    <aside className="k-mkt-side">
      <dl>
        <dt>{t('listing.side.publisher')}</dt>
        <dd>
          {kettu ? (
            <>
              {kettu}
              <KettuMark />
            </>
          ) : origin?.kind === 'community' ? (
            origin.handle
          ) : origin?.kind === 'github' ? (
            (githubRepo(origin.url)?.split('/')[0] ?? 'GitHub')
          ) : (
            t('workflow.side.you')
          )}
        </dd>
        <dt>{t('workflow.side.kind')}</dt>
        <dd>{t('kind.workflow')}</dd>
        {origin?.kind === 'community' && (
          <>
            <dt>{t('community.side.name')}</dt>
            <dd className="k-mkt-mono" data-selectable="">
              @{origin.handle}/{origin.slug}
            </dd>
            <dt>{t('listing.side.listedIn')}</dt>
            <dd>{t('community.source')}</dd>
          </>
        )}
        {origin?.kind === 'github' && (
          <>
            <dt>{t('listing.side.repository')}</dt>
            <dd>
              <ExternalLink href={githubPage(origin.url)} />
            </dd>
          </>
        )}
        {entry.file && (
          <>
            <dt>{t('workflow.side.file')}</dt>
            <dd className="k-workflow-side__file">
              <span className="k-mkt-mono" data-selectable="">
                {homeShort(entry.file)}
              </span>
              <PlaceAction path={entry.file} icon />
            </dd>
          </>
        )}
        {tools && (
          <>
            <dt>{t('workflow.side.mcp')}</dt>
            <dd>{tools.mcp.join(', ') || none}</dd>
            <dt>{t('workflow.side.skills')}</dt>
            <dd>{tools.skills.join(', ') || none}</dd>
          </>
        )}
        {origin?.kind === 'agent' && (
          <>
            <dt>{t('workflow.side.madeIn')}</dt>
            <dd>
              {session ? (
                <button
                  type="button"
                  className="k-mkt-link"
                  onClick={() => openSession(session.id, session.projectPath)}
                >
                  <span>{session.title || t('workflow.approval.untitled')}</span>
                </button>
              ) : (
                (pluginName(origin.sessionId) ?? t('workflow.side.sessionGone'))
              )}
            </dd>
          </>
        )}
      </dl>
      {origin?.kind === 'community' && (
        <>
          <button type="button" className="k-mkt-report" onClick={() => setReporting(true)}>
            <Icon icon={Flag02Icon} size={13} />
            {t('community.report')}
          </button>
          <ReportDialog
            listing={{
              id: origin.listingId,
              name: workflow ? workflowName(entry, i18n.language) : entry.name,
            }}
            open={reporting}
            onOpenChange={setReporting}
          />
        </>
      )}
    </aside>
  )
}
