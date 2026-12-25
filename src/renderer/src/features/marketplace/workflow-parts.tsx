// What a workflow's page tells under its picture: how it goes once it is here, its flow and its rules,
// what it lets agents do, and its file.

import { useState } from 'react'
import {
  CheckmarkCircle02Icon,
  CommandLineIcon,
  PlugSocketIcon,
  PlusSignIcon,
  RefreshIcon,
  SparklesIcon,
  UserCheck01Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  outcomeName,
  stepName,
  type StepPick,
  type WireWorkflowEntry,
  type Workflow,
  type WorkflowStep,
} from '@shared/workflow'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { MarketButton, MarketStatus, Shelf, Tray, TrayLine } from './market-ui'
import { catalogServers, itemKey } from './model'
import { ChangedTimes, FileText, UnreadFile, WorkflowDiff } from './workflow-file'
import { useWorkflowFile } from './use-workflow-file'
import { FlowChart, StepsOutline } from './workflow-flow'
import { backArrowsOf, flowGroups, waitsForYou, workflowTools } from './workflow-model'

/** How a workflow goes once it is here: picked for a request, waiting for the user, kept as is. */
export function AfterInstall({ waits }: { waits: readonly string[] }) {
  const { t } = useTranslation('marketplace')
  const what = waits.join(t('market.next.waitsJoin'))
  return (
    <Shelf title={t('market.item.afterInstall')}>
      <Tray>
        <TrayLine
          icon={PlusSignIcon}
          title={t('market.next.pick')}
          line={t('market.next.pickLine')}
        />
        {waits.length > 0 ? (
          <TrayLine
            icon={UserIcon}
            title={t('market.next.waits', { what })}
            line={t('market.next.waitsLine')}
          />
        ) : (
          <TrayLine
            icon={CheckmarkCircle02Icon}
            title={t('market.next.noWait')}
            line={t('market.next.noWaitLine')}
          />
        )}
        <TrayLine
          icon={RefreshIcon}
          title={t('market.next.newVersion')}
          line={t('market.next.newVersionLine')}
        />
      </Tray>
    </Shelf>
  )
}

/** What each step tells its agent and where it goes from there, shown when asked for. */
export function EachStep({ workflow }: { workflow: Workflow }) {
  const { t } = useTranslation('marketplace')
  const [open, setOpen] = useState(false)
  return (
    <Shelf
      title={t('workflow.steps.title')}
      end={
        <MarketButton look="quiet" aria-expanded={open} onClick={() => setOpen(!open)}>
          {t(open ? 'workflow.file.hide' : 'workflow.file.show')}
        </MarketButton>
      }
    >
      {open && <StepsOutline workflow={workflow} />}
    </Shelf>
  )
}

/**
 * The flow as a chart, for one the row of steps can not tell: steps side by side, sent back or
 * ended early. The rules stand under it in words.
 */
export function WorkflowFlow({
  workflow,
  pins,
}: {
  workflow: Workflow
  pins?: Record<string, StepPick>
}) {
  const { t, i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const ends = new Set(workflow.steps.flatMap((step) => step.outcomes.map((o) => o.end)))
  const backs = workflow.steps.flatMap((step) =>
    backArrowsOf(workflow, step).map((outcome) => ({ step, outcome })),
  )
  if (
    backs.length === 0 &&
    !ends.has('dropped') &&
    !flowGroups(workflow).some((g) => g.length > 1)
  ) {
    return null
  }
  return (
    <Shelf title={t('workflow.flow.title')}>
      <FlowChart workflow={workflow} pins={pins} />
      {(backs.length > 0 || ends.has('dropped')) && (
        <div className="mkt-lines k-workflow-flow">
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
    </Shelf>
  )
}

/** What it lets agents do, with a way to get each server and skill it names that is not here. */
export function WorkflowNeeds({ workflow, pending }: { workflow: Workflow; pending: boolean }) {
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

  if (agents.length === 0 && mcp.length === 0 && skills.length === 0 && wait.length === 0)
    return null
  // Before it is installed, only what is missing here is worth a word besides its steps.
  if (pending && mcp.length === 0 && skills.length === 0) return null
  const tool = (
    icon: IconSvgElement,
    kind: string,
    name: string,
    here: boolean,
    get: () => void,
  ) => (
    <TrayLine
      key={`${kind}:${name}`}
      icon={icon}
      title={name}
      line={here ? `${kind} · ${t('market.is.installed')}` : kind}
    >
      {!here && (
        <span>
          <MarketStatus tone="warn">{t('workflow.needs.missingBadge')}</MarketStatus>
          <MarketButton deed="get" onClick={get}>
            {t('market.do.install')}
          </MarketButton>
        </span>
      )}
    </TrayLine>
  )
  return (
    <Shelf title={pending ? t('workflow.needs.titlePending') : t('workflow.needs.title')}>
      <Tray>
        {agents.length > 0 && (
          <TrayLine icon={CommandLineIcon} title={t('workflow.needs.work')} line={names(agents)} />
        )}
        {mcp.map((name) =>
          tool(
            PlugSocketIcon,
            t('market.one.mcp'),
            name,
            name.toLowerCase() === 'kettu' || installedMcpNames.has(name.toLowerCase()),
            () => openMissingMcp(name),
          ),
        )}
        {skills.map((name) =>
          tool(
            SparklesIcon,
            t('market.one.skill'),
            name,
            installedSkillNames.has(name.toLowerCase()),
            () => openMissingSkill(name),
          ),
        )}
        {wait.length > 0 && (
          <TrayLine icon={UserCheck01Icon} title={t('workflow.needs.wait')} line={names(wait)} />
        )}
      </Tray>
    </Shelf>
  )
}

/** The workflow's file, shown when asked for, or at once when it does not read. */
export function WorkflowFile({
  entry,
  open: openAtFirst,
}: {
  entry: WireWorkflowEntry
  open: boolean
}) {
  const { t } = useTranslation('marketplace')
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
    <Shelf
      title={showingDiff ? t('workflow.approval.changesTitle') : t('workflow.file.title')}
      end={
        <MarketButton look="quiet" aria-expanded={open} onClick={() => setOpen((shown) => !shown)}>
          {open ? t('workflow.file.hide') : t('workflow.file.show')}
        </MarketButton>
      }
    >
      {open &&
        (error ? (
          <UnreadFile error={error} retry={retry} />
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
    </Shelf>
  )
}
