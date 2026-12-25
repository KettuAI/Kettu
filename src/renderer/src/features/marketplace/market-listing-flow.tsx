// A workflow's page before it is installed: its steps, where it waits for the user, what each step
// says and what it lets agents do.

import { ViewIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { hostIsSince } from '@shared/project-menu'
import { workflowParallelMinKettuVersion } from '@shared/workflow'
import { useProjectHostVersion } from '@renderer/features/sidebar/project-menu-model'
import { useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { useHostAway } from '@renderer/stores/window-host'
import { useBusy } from './hooks'
import { ItemAlert } from './item-frame'
import { listingLinks } from './item-page-facts'
import { NeedsKettuNotice, PreviewButton, UpdateKettu } from './listed-parts'
import { listingAbout, useListedItem } from './use-listed-item'
import type { ListedPageProps } from './listed-page'
import { ItemButton, ItemPage, MoreMenu } from './market-item'
import { AskShelf, ReadmeShelf, ShotsShelf } from './market-item-parts'
import { installsFact, linkFact, versionFact } from './market-facts'
import { StepsPicture } from './market-pictures'
import { useStepsLine } from './flow-steps'
import { MarketButton } from './market-ui'
import { itemKey } from './model'
import { communitySubject } from './tile-art'
import { ItemTile } from './tiles'
import { addCommunityWorkflow, useListingWorkflow } from './workflow-actions'
import { AfterInstall, EachStep, WorkflowFlow, WorkflowNeeds } from './workflow-parts'
import { listedFlow, localSteps, useListingFlow } from './listing-flow'
import { WorkflowListing } from './workflow-listing'
import { useWorkflowComputers } from './workflow-computers'

/** A workflow's listing, or the workflow itself once it is here. */
export function ListedFlowPage(props: ListedPageProps) {
  const entry = useListingWorkflow(props.listing.id)
  return entry && !props.preview ? (
    <WorkflowListing
      id={entry.id}
      tab={props.tab}
      back={props.back.onBack}
      backLabel={props.back.label}
    />
  ) : (
    <ListedFlow {...props} />
  )
}

function ListedFlow({
  listing,
  icon,
  screenshots = [],
  tab,
  back,
  preview = false,
}: ListedPageProps) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const busy = useBusy(busyKey('community', listing.id))
  const hostVersion = useProjectHostVersion(scope.hostId)
  const flow = useListingFlow(listing)
  const { workflow } = flow
  const minKettu = listing.minKettuVersion ?? workflowParallelMinKettuVersion(workflow)
  const item = useListedItem(listing, { preview, workflow, minKettu })
  const line = useStepsLine()
  const computers = useWorkflowComputers(listing, tab, !preview)
  const needs =
    item.needs ??
    (!preview && minKettu && hostVersion && !hostIsSince(hostVersion, minKettu)
      ? { kettu: minKettu, current: hostVersion }
      : null)
  const steps = workflow ? localSteps(workflow, i18n.language) : listedFlow(listing)
  const links = listingLinks(listing)
  const subject = communitySubject({ ...listing, icon })
  const add = (approve: boolean) =>
    void addCommunityWorkflow(scope, listing, { tab, stay: true, approve })
  return (
    <>
      <ItemPage
        item={itemKey({ kind: 'community', id: listing.id })}
        back={back}
        tile={<ItemTile subject={subject} size="big" />}
        name={item.name}
        kindLabel={t('market.one.workflow')}
        line={item.line}
        about={listingAbout(listing, {
          name: item.name,
          kind: 'workflow',
          tile: <ItemTile subject={subject} />,
          installed: false,
        })}
        action={
          preview ? (
            <PreviewButton>{t('market.do.installAndApprove')}</PreviewButton>
          ) : needs ? (
            <UpdateKettu />
          ) : (
            <ItemButton deed="get" busy={busy} disabled={offline} onClick={() => add(true)}>
              {t(busy ? 'market.is.installing' : 'market.do.installAndApprove')}
            </ItemButton>
          )
        }
        menu={
          <MoreMenu
            name={item.name}
            actions={[
              item.share,
              !preview &&
                !needs && {
                  label: t('workflow.addForReview'),
                  icon: ViewIcon,
                  disabled: busy || offline,
                  onSelect: () => add(false),
                },
              item.report,
            ]}
          />
        }
        facts={[
          installsFact(t, listing.visibility === 'private' ? null : listing.installs),
          steps.length > 0 && { label: t('market.facts.steps'), value: line(steps) },
          { label: t('market.facts.worksWith'), value: t('market.facts.allAgents') },
          versionFact(t, listing.version),
          linkFact(t, links),
        ]}
        notice={
          needs ? (
            <NeedsKettuNotice needs={needs} />
          ) : flow.problem !== null && steps.length === 0 ? (
            <ItemAlert title={t('workflow.preview.none')} line={flow.problem}>
              {flow.retry && (
                <MarketButton onClick={flow.retry}>{t('market.do.tryAgain')}</MarketButton>
              )}
            </ItemAlert>
          ) : null
        }
      >
        {steps.length > 0 && (
          <div className="mkt-stage">
            <StepsPicture steps={steps} all />
          </div>
        )}
        {screenshots.length > 0 && (
          <ShotsShelf
            images={screenshots.map((src, index) => ({
              src,
              alt: t('itemPage.v5.screenshotAlt', { name: item.name, count: index + 1 }),
            }))}
          />
        )}
        <AskShelf prompts={item.examples} />
        <AfterInstall waits={steps.filter(({ by }) => by === 'you').map(({ name }) => name)} />
        {workflow && (
          <>
            <WorkflowFlow workflow={workflow} />
            <EachStep workflow={workflow} />
            <WorkflowNeeds workflow={workflow} pending />
          </>
        )}
        {computers}
        {item.readme && (
          <ReadmeShelf original={item.readme.original} versions={item.readme.versions} />
        )}
      </ItemPage>
      {item.dialogs}
    </>
  )
}
