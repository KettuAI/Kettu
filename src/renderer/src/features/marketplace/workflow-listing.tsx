// A workflow's page once it is here: its steps, what waits for the user, each step with who does it,
// what it lets agents do and its file. One not approved yet, or with a new version, says so on top.

import { useState } from 'react'
import {
  ArrowReloadHorizontalIcon,
  ArrowUp02Icon,
  Copy01Icon,
  Delete02Icon,
  File02Icon,
  Flag01Icon,
  PencilEdit02Icon,
  Upload01Icon,
  UserCheck01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { cleanItemCopy } from '@shared/marketplace-item'
import { settledVersion } from '@shared/marketplace-updates'
import {
  LEGACY_OFFICIAL,
  MAX_TASK_STEPS,
  workflowParallelMinKettuVersion,
  type WireWorkflowEntry,
} from '@shared/workflow'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { PlaceAction } from '@renderer/features/settings/places'
import {
  useCloudOffHere,
  useMarketplaceCatalogOffHere,
} from '@renderer/features/settings/use-cloud-off-here'
import { basename, mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { agentName } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { usePluginNames } from '@renderer/stores/plugin-names'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession, openWorkflowEditor, type MarketplaceTab } from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { checkCommunityListingUpdate } from './detail-update-check'
import { ItemAlert, ItemBones, ItemFrame, ItemGone, ItemNotice, ItemUnread } from './item-frame'
import { listingExamples, listingLinks } from './item-page-facts'
import type { TalkAbout } from './item-social'
import { LeaveDialog } from './leave-dialog'
import { listingAbout, useShareAction } from './use-listed-item'
import { ItemButton, ItemPage, MoreMenu, type ItemAction } from './market-item'
import { AskShelf } from './market-item-parts'
import { installsFact, sourceFact, versionFact } from './market-facts'
import { useWorkflowComputers } from './workflow-computers'
import { KETTU_MAKER, listingMaker, type Maker } from './makers'
import { StepsPicture } from './market-pictures'
import { useStepsLine } from './flow-steps'
import { MarketButton, MarketStatus, type MarketFact } from './market-ui'
import { homeShort, itemKey, parentPath } from './model'
import { FromPluginOrigin } from './plugin-ui'
import { openPublishFolder } from './publish-flow'
import { startRequestWith } from './ready'
import { ItemReport } from './item-report'
import { useSourceListing } from './share-hooks'
import { workflowSubject } from './tile-art'
import { ItemTile } from './tiles'
import { useBackLabel } from './use-item-back'
import { useInstalledText } from './use-item-text'
import {
  duplicateWorkflow,
  retryWorkflows,
  reviewWorkflowVersion,
  setWorkflowEnabled,
  useAskedReview,
  useNewWorkflowVersion,
  useWorkflowStanding,
  useWorkflows,
} from './workflow-actions'
import { Problems } from './workflow-file'
import { localSteps } from './listing-flow'
import {
  awaitsApproval,
  backArrowsOf,
  choosesVersion,
  githubPage,
  githubRepo,
  kettuPublisher,
  listingOrigin,
  workflowState,
} from './workflow-model'
import { AfterInstall, WorkflowFile, WorkflowFlow, WorkflowNeeds } from './workflow-parts'
import { WorkflowReviewDialog } from './workflow-review'
import { WorkflowSteps } from './workflow-steps'

export function WorkflowListing({
  id,
  tab,
  back,
  backLabel,
}: {
  id: string
  tab: MarketplaceTab
  back: () => void
  backLabel?: string
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { entries, loaded, error } = useWorkflows()
  const from = useBackLabel(tab)
  const way = { label: backLabel ?? from, onBack: back }
  const entry = entries.find((e) => e.id === id)
  if (entry) return <WorkflowPage key={entry.id} entry={entry} tab={tab} back={way} />
  return (
    <ItemFrame back={way}>
      {!loaded ? (
        <ItemBones />
      ) : error ? (
        <ItemUnread
          title={t('workflow.readFailedTitle')}
          error={error}
          retry={() => void retryWorkflows(scope)}
        />
      ) : (
        <ItemGone title={t('workflow.missingTitle')} line={t('workflow.missingText')} />
      )}
    </ItemFrame>
  )
}

function WorkflowPage({
  entry,
  tab,
  back,
}: {
  entry: WireWorkflowEntry
  tab: MarketplaceTab
  back: { label: string; onBack: () => void }
}) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const texts = useInstalledText()
  const stepsLine = useStepsLine()
  const origin = listingOrigin(entry)
  const listing = useSourceListing(origin?.listingId ?? null)
  const computers = useWorkflowComputers(listing, tab)
  const next = useNewWorkflowVersion(entry)
  const { takenDown } = useWorkflowStanding(entry)
  const [reviewing, setReviewing] = useState(false)
  const [fetching, setFetching] = useState(false)
  const [toggling, setToggling] = useState(false)
  const maker = useWorkflowMaker(entry)
  const facts = useWorkflowFacts(entry)
  const { workflow } = entry
  const text = texts.workflow(entry)
  const { name } = text
  const state = workflowState(entry)

  const asked = useAskedReview((s) => s.id === entry.id)
  const showReview = (open: boolean) => {
    if (asked) useAskedReview.setState({ id: null })
    setReviewing(open)
  }

  const review = async () => {
    setFetching(true)
    // The newest version is brought beside the approved one first, so the two can be compared.
    const outcome = await reviewWorkflowVersion(scope, entry, name, { stay: true })
    setFetching(false)
    if (outcome === 'needs-review') setReviewing(true)
  }

  const subject = workflowSubject(entry)
  const own = {
    name,
    kind: 'workflow' as const,
    tile: <ItemTile subject={subject} />,
    installed: true,
    version: origin?.version ?? null,
  }
  const about: TalkAbout = listing
    ? listingAbout(listing, own)
    : {
        ...own,
        listing: null,
        maker,
        mine: entry.source === 'agent' || entry.source === 'user',
        repository: entry.origin?.kind === 'github' ? githubPage(entry.origin.url) : null,
      }
  const menu = useWorkflowMenu(
    entry,
    name,
    listing?.shareUrl,
    listing?.mine === true,
    back.onBack,
    about,
  )
  const steps = workflow ? localSteps(workflow, i18n.language) : []
  const waiting = awaitsApproval(entry)
  const enabled = entry.enabled !== false

  const notice =
    waiting && !choosesVersion(entry) ? (
      <ItemNotice
        icon={UserCheck01Icon}
        warn
        title={t(
          entry.approval === 'changed'
            ? 'workflow.approval.changedTitle'
            : entry.source === 'agent'
              ? 'workflow.approval.agentTitle'
              : 'workflow.approval.title',
        )}
      >
        <MarketButton deed="warn" disabled={offline} onClick={() => setReviewing(true)}>
          {t('market.do.approve')}
        </MarketButton>
      </ItemNotice>
    ) : next ? (
      <ItemNotice
        icon={ArrowUp02Icon}
        warn
        title={
          choosesVersion(entry)
            ? t(
                entry.pending?.edited
                  ? 'workflow.version.editedTitle'
                  : 'workflow.version.mayEditedTitle',
              )
            : next.version
              ? t('workflow.version.titleNamed', { version: next.version })
              : t('workflow.version.title')
        }
        line={t('market.next.newVersionLine')}
      >
        <MarketButton deed="new" busy={fetching} disabled={offline} onClick={() => void review()}>
          {t('market.do.review')}
        </MarketButton>
      </ItemNotice>
    ) : takenDown ? (
      <ItemAlert title={t('community.takenDownLine')} />
    ) : null

  return (
    <>
      <ItemPage
        item={itemKey({ kind: 'workflow', id: entry.id })}
        back={back}
        tile={<ItemTile subject={subject} size="big" />}
        name={name}
        kindLabel={t('market.one.workflow')}
        line={cleanItemCopy(text.description)}
        about={about}
        action={
          waiting ? (
            <ItemButton deed="warn" disabled={offline} onClick={() => setReviewing(true)}>
              {t('market.do.approve')}
            </ItemButton>
          ) : state !== 'ready' ? (
            menu.edit && (
              <ItemButton deed="warn" onClick={menu.edit}>
                {t('workflow.editButton')}
              </ItemButton>
            )
          ) : enabled ? (
            <ItemButton deed="own" onClick={() => startRequestWith(entry.id)}>
              {t('market.do.startRequest')}
            </ItemButton>
          ) : (
            <ItemButton
              deed="own"
              busy={toggling}
              disabled={offline}
              onClick={() => {
                setToggling(true)
                void setWorkflowEnabled(scope, entry.id, true).finally(() => setToggling(false))
              }}
            >
              {t('market.do.turnOn')}
            </ItemButton>
          )
        }
        menu={<MoreMenu name={name} actions={menu.actions} />}
        state={
          <>
            {state !== 'ready' ? (
              <MarketStatus tone="warn">{t(`workflow.state.${state}`)}</MarketStatus>
            ) : !enabled ? (
              <MarketStatus tone="off">{t('market.is.off')}</MarketStatus>
            ) : next?.version ? (
              <MarketStatus tone="new">
                {t('market.is.updateReady', { version: next.version })}
              </MarketStatus>
            ) : (
              <MarketStatus tone="ok">
                {origin
                  ? t('market.is.approved', { version: settledVersion(entry) ?? origin.version })
                  : t('market.is.on')}
              </MarketStatus>
            )}
          </>
        }
        toggle={
          <SettingSwitch
            label={t('listing.switch', { name })}
            checked={enabled}
            disabled={toggling || offline}
            onChange={(on) => {
              setToggling(true)
              void setWorkflowEnabled(scope, entry.id, on).finally(() => setToggling(false))
            }}
          />
        }
        facts={[
          installsFact(t, listing?.visibility === 'private' ? null : listing?.installs),
          steps.length > 0 && { label: t('market.facts.steps'), value: stepsLine(steps) },
          { label: t('market.facts.worksWith'), value: t('market.facts.allAgents') },
          versionFact(t, origin?.version),
          sourceFact(t, listing ? listingLinks(listing).repository : null),
          ...facts,
        ]}
        notice={notice}
      >
        {entry.problems.length > 0 && <Problems workflow={workflow} problems={entry.problems} />}
        {steps.length > 0 && (
          <div className="mkt-stage">
            <StepsPicture steps={steps} all />
          </div>
        )}
        {listing && (
          <AskShelf
            prompts={listingExamples(listing, i18n.language)}
            installed={state === 'ready'}
          />
        )}
        {workflow && (
          <>
            <AfterInstall waits={steps.filter(({ by }) => by === 'you').map((step) => step.name)} />
            <WorkflowFlow workflow={workflow} pins={entry.pins} />
            <WorkflowSteps entry={entry} workflow={workflow} />
            <WorkflowNeeds workflow={workflow} pending={waiting} />
          </>
        )}
        {computers}
        <WorkflowFile entry={entry} open={!workflow} />
      </ItemPage>
      {menu.dialogs}
      <WorkflowReviewDialog
        entry={entry}
        name={name}
        open={(reviewing || asked) && (waiting || entry.pending !== null)}
        onOpenChange={showReview}
        onRemove={
          menu.remove
            ? () => {
                showReview(false)
                menu.remove?.()
              }
            : undefined
        }
      />
    </>
  )
}

/** Who a workflow comes from, when no listing says it. */
function useWorkflowMaker(entry: WireWorkflowEntry): Maker | null {
  const { t } = useTranslation('marketplace')
  const pluginName = usePluginNames(useHostScope().hostId)
  const { origin } = entry
  if (kettuPublisher(entry)) return KETTU_MAKER
  if (origin?.kind === 'plugin') return null
  if (origin?.kind === 'community') {
    return listingMaker({ handle: origin.handle, official: origin.official === true })
  }
  const name =
    origin?.kind === 'github'
      ? (githubRepo(origin.url)?.split('/')[0] ?? 'GitHub')
      : origin?.kind === 'agent'
        ? (pluginName(origin.sessionId) ?? agentName(origin.agentId))
        : t('workflow.side.you')
  return { name, page: null, shape: 'person' }
}

/** Where it came from, its file, and how its steps run, for the rows beside the page. */
function useWorkflowFacts(entry: WireWorkflowEntry): (MarketFact | null | false)[] {
  const { t } = useTranslation('marketplace')
  const pluginName = usePluginNames(useHostScope().hostId)
  const { origin, workflow, file } = entry
  const session = useSessionsStore((s) =>
    origin?.kind === 'agent' ? (s.byId[origin.sessionId] ?? null) : null,
  )
  const backs = workflow?.steps.some((step) => backArrowsOf(workflow, step).length > 0) ?? false
  return [
    origin?.kind === 'github' && sourceFact(t, githubPage(origin.url)),
    origin?.kind === 'file' && { label: t('market.facts.source'), value: origin.name },
    origin?.kind === 'plugin' && {
      label: t('market.facts.partOf'),
      value: <FromPluginOrigin origin={origin} />,
    },
    origin?.kind === 'agent' && {
      label: t('workflow.side.madeIn'),
      value: session
        ? session.title || t('workflow.approval.untitled')
        : (pluginName(origin.sessionId) ?? t('workflow.side.sessionGone')),
      onClick: session ? () => openSession(session.id, session.projectPath) : undefined,
    },
    backs && {
      label: t('workflow.facts.sendBack'),
      value: t('workflow.facts.sendBackLimit', { count: workflow!.sendBackLimit }),
    },
    workflow?.parallel !== undefined &&
      workflow.parallel !== MAX_TASK_STEPS && {
        label: t('workflow.facts.parallel'),
        value: t('workflow.facts.parallelLimit', { count: workflow.parallel }),
      },
    entry.addedAt !== null &&
      origin?.kind !== 'community' && {
        label: t('workflow.facts.added'),
        value: mediumAgo(entry.addedAt),
      },
    file !== null && {
      label: t('workflow.side.file'),
      title: homeShort(file),
      value: (
        <span className="mkt-fact-file">
          <span data-selectable="">{basename(file)}</span>
          <PlaceAction path={file} icon />
        </span>
      ),
    },
  ]
}

/** Everything else there is to do with a workflow that is here, and the dialogs that ask first. */
function useWorkflowMenu(
  entry: WireWorkflowEntry,
  name: string,
  shareUrl: string | null | undefined,
  mine: boolean,
  onRemoved: () => void,
  about: TalkAbout,
) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const cloudOff = useCloudOffHere()
  const catalogOff = useMarketplaceCatalogOffHere()
  const [removing, setRemoving] = useState(false)
  const [reporting, setReporting] = useState(false)
  const [checking, setChecking] = useState(false)
  const [duplicating, setDuplicating] = useState(false)
  const { origin, file } = entry
  const share = useShareAction(shareUrl, workflowParallelMinKettuVersion(entry.workflow))
  // What another source keeps up to date is changed in a copy, so its updates still apply.
  const theirs =
    entry.source === LEGACY_OFFICIAL ||
    origin?.kind === 'community' ||
    origin?.kind === 'github' ||
    origin?.kind === 'plugin'
  // An older host's own workflows stay, and a plugin's leaves with the plugin.
  const removable = entry.source !== LEGACY_OFFICIAL && origin?.kind !== 'plugin'
  const checkable = removable && (origin?.kind === 'community' || origin?.kind === 'github')
  const edit = theirs ? null : () => openWorkflowEditor(entry.id, scope.hostId)

  const check = async () => {
    setChecking(true)
    try {
      if (origin?.kind === 'community') {
        await checkCommunityListingUpdate({
          scope,
          listingId: origin.listingId,
          installedVersion: settledVersion(entry) ?? origin.version,
          name,
          cloudOff: catalogOff,
        })
        return
      }
      const { changed, entry: now } = await scope.request('workflows.update', {
        workflowId: entry.id,
      })
      await retryWorkflows(scope)
      toast(
        t(
          choosesVersion(now)
            ? 'workflow.update.edited'
            : changed || now.pending
              ? 'workflow.update.changed'
              : now.kept
                ? 'workflow.update.kept'
                : 'workflow.update.same',
          { name },
        ),
      )
    } catch (error) {
      toast(t('workflow.update.failed', { name, error: errorMessage(error) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setChecking(false)
    }
  }

  const actions: (ItemAction | null | false)[] = [
    share.action,
    edit && { label: t('workflow.editButton'), icon: PencilEdit02Icon, onSelect: edit },
    theirs && {
      label: t('workflow.duplicateAndEdit'),
      icon: Copy01Icon,
      disabled: duplicating || offline,
      onSelect: () => {
        setDuplicating(true)
        void duplicateWorkflow(scope, entry, openWorkflowEditor).finally(() =>
          setDuplicating(false),
        )
      },
    },
    checkable && {
      label: t(checking ? 'updates.checking' : 'updates.check'),
      icon: ArrowReloadHorizontalIcon,
      disabled: checking || offline,
      onSelect: () => void check(),
    },
    removable &&
      !isWeb &&
      !cloudOff &&
      file !== null &&
      origin?.kind !== 'community' && {
        label: t('v2.publishHere'),
        icon: Upload01Icon,
        onSelect: () => openPublishFolder({ path: parentPath(file), draftId: null }),
      },
    origin?.kind === 'community' &&
      !mine &&
      !cloudOff && {
        label: t('market.do.report'),
        icon: Flag01Icon,
        disabled: offline,
        onSelect: () => setReporting(true),
      },
    removable && {
      label: t(origin?.kind === 'community' ? 'market.do.uninstall' : 'workflow.remove.menu'),
      icon: Delete02Icon,
      danger: true,
      divider: true,
      disabled: offline,
      onSelect: () => setRemoving(true),
    },
  ]
  const listed = origin?.kind === 'community'
  return {
    edit,
    remove: removable ? () => setRemoving(true) : null,
    actions,
    dialogs: (
      <>
        {share.dialog}
        {origin?.kind === 'community' && (
          <ItemReport
            about={about}
            listing={{ id: origin.listingId, name }}
            open={reporting}
            onOpenChange={setReporting}
          />
        )}
        <LeaveDialog
          open={removing}
          onOpenChange={setRemoving}
          tile={<ItemTile subject={workflowSubject(entry)} />}
          name={name}
          kindLabel={t('market.one.workflow')}
          title={listed ? undefined : t('workflow.remove.title', { name })}
          rows={[
            {
              key: 'file',
              icon: File02Icon,
              title: t('market.leave.flowFiles'),
              note: t('market.leave.flowLine'),
            },
          ]}
          note={null}
          confirm={listed ? undefined : t('workflow.remove.confirm')}
          action={async () => {
            await scope.request('workflows.remove', { workflowId: entry.id })
            onRemoved()
            await retryWorkflows(scope)
            void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
            toast(t('market.get.gone', { name }), undefined, { tone: 'success' })
          }}
        />
      </>
    ),
  }
}
