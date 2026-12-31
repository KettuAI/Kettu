// Settings, Agents and their harnesses as data.

import { useMemo, useState } from 'react'
import { PackageIcon, SparklesIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { sortAgentsForSettingsList } from '@shared/agent-availability'
import { isHarnessInstalled } from '@shared/harness-install-state'
import { matchesHarnessQuery, sortHarnessesByName } from '@shared/harness-list'
import type { AgentId, HarnessId } from '@shared/thread'
import { useHostContext } from '@renderer/lib/host-features'
import { harnessStatuses, usableAgents } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  openAgentSettings,
  openHarnessSettings,
  openSettingsRow,
  useViewStore,
} from '@renderer/stores/view'
import { useIdleSessionRows } from './idle-sessions'
import { useStartedSessionRows } from './started-sessions'
import { useUserCommandsRolesRows } from './user-commands-roles'
import { useWorkflowRows } from './workflow-settings'
import { useBotSettingsRows } from './bot-settings'
import { lazyPart } from '@renderer/components/lazy-part'
import {
  AgentListItemById,
  AgentsFooter,
  AgentsGroupActions,
  AgentsSortableCard,
  NoAgents,
} from './agents-section'
import {
  HarnessUpdateCheck,
  HarnessesFooter,
  HarnessListItemById,
  HarnessMissingSearch,
  HarnessPage,
} from './harness-section'
import { environmentText } from './environment-text'
import type { GroupDef, RowDef, SectionDef } from './model'
import { DefaultAgent, GeneralSwitch, ToolLoopAbortCapChoice } from './general-controls'
import { LightModelChoice } from './light-model-controls'
import { group } from './section-group'

const AgentPage = lazyPart(() => import('./agent-page').then((m) => ({ default: m.AgentPage })))

export function useAgentsSection(): SectionDef {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const { useAgentsStore, useSettingsStore } = useHostScope()
  const hasAtLimit = useSettingsStore((s) => s.settings.atLimit !== undefined)
  const agentMetaKey = useAgentsStore((s) =>
    sortAgentsForSettingsList(usableAgents(s.order, s.byId))
      .map(
        (status) =>
          `${status.id}\0${status.name}\0${status.account?.label ?? ''}\0${status.harnessName} ${
            status.account?.kind === 'none' ? '' : (status.account?.email ?? '')
          }`,
      )
      .join('\n'),
  )
  const idleRows = useIdleSessionRows()
  const startedRows = useStartedSessionRows()
  const workflowRows = useWorkflowRows()
  const botRows = useBotSettingsRows()
  const userCommandsRolesRows = useUserCommandsRolesRows()

  return useMemo(() => {
    const agentMeta = agentMetaKey
      ? agentMetaKey.split('\n').map((line) => {
          const [id, name, accountLabel, keywords] = line.split('\0')
          return {
            id: id as AgentId,
            name: name ?? '',
            accountLabel: accountLabel ?? '',
            keywords: keywords ?? '',
          }
        })
      : []
    const sessions = group('sessions', t('agents.groups.sessions'))
    const sessionRows: RowDef[] = [
      {
        id: 'default-agent',
        setting: 'general.default-agent',
        group: sessions,
        layout: 'block',
        render: (text) => <DefaultAgent text={text} />,
      },
      {
        id: 'light-model',
        setting: 'general.light-model',
        group: sessions,
        render: () => <LightModelChoice label={t('general.lightModel.name')} />,
      },
      {
        id: 'tool-loop-abort-cap',
        setting: 'general.tool-loop-abort-cap',
        group: sessions,
        render: () => <ToolLoopAbortCapChoice />,
      },
      {
        id: 'strict-permissions',
        setting: 'general.strict-permissions',
        group: sessions,
        render: () => (
          <GeneralSwitch field="strictPermissions" label={t('general.strictPermissions.name')} />
        ),
      },
      {
        id: 'agent-passwords',
        setting: 'general.agent-passwords',
        group: sessions,
        render: () => (
          <GeneralSwitch field="agentPasswords" label={t('general.agentPasswords.name')} />
        ),
      },
    ]
    // The footer goes under the list, so the workflow groups after it keep their own notes.
    const list: GroupDef =
      agentMeta.length === 0
        ? {
            id: 'agents',
            label: t('agents.groups.list', onHost),
            actions: <AgentsGroupActions />,
            unlabeled: true,
            note: <AgentsFooter />,
          }
        : {
            id: 'agents',
            label: t('agents.groups.list', onHost),
            count: agentMeta.length,
            description: t('agents.order.caption'),
            actions: <AgentsGroupActions />,
            card: (rows) => <AgentsSortableCard rows={rows} />,
            note: <AgentsFooter />,
          }
    const row = (item: (typeof agentMeta)[number]): RowDef => ({
      id: item.id,
      setting: 'agents.agents',
      item: {
        name: item.name,
        ...(item.accountLabel ? { description: item.accountLabel } : {}),
        keywords: item.keywords,
      },
      group: list,
      layout: 'custom',
      render: () => <AgentListItemById agentId={item.id} />,
      open: () => openAgentSettings(item.id),
    })
    return {
      id: 'agents',
      title: t('sections.agents'),
      description: t('pages.agents', onHost),
      icon: SparklesIcon,
      rows: [
        ...(agentMeta.length === 0
          ? ([
              {
                id: 'no-agents',
                setting: 'agents.agents',
                item: { name: t('agents.empty.title'), keywords: t('agents.empty.keywords') },
                group: list,
                layout: 'custom' as const,
                render: () => <NoAgents />,
              },
            ] satisfies RowDef[])
          : ([
              ...agentMeta.map(row),
              {
                // Search still finds it; the list's head carries the one Add agent.
                id: 'add-agent',
                setting: 'agents.add-agent',
                group: list,
                searchOnly: true,
                layout: 'custom' as const,
                render: () => null,
              },
              {
                id: 'agent-order',
                setting: 'agents.order',
                group: list,
                searchOnly: true,
                layout: 'custom' as const,
                render: () => null,
              },
              ...(hasAtLimit
                ? agentMeta.map((item): RowDef => ({
                    id: `at-limit:${item.id}`,
                    setting: 'agents.at-limit',
                    item: {
                      name: `${item.name} · ${t('agents.atLimit.name')}`,
                      description: t('agents.atLimit.catalogDescription'),
                      keywords: `${item.name} ${item.keywords}`,
                    },
                    group: list,
                    searchOnly: true,
                    layout: 'custom',
                    render: () => null,
                    open: () => openSettingsRow('agents', item.id, 'at-limit'),
                  }))
                : []),
            ] satisfies RowDef[])),
        ...sessionRows,
        ...idleRows,
        ...startedRows,
        ...workflowRows,
        ...botRows,
        ...userCommandsRolesRows,
      ],
      itemPage: (agentId) => <AgentPage agentId={agentId as AgentId} />,
    }
  }, [
    agentMetaKey,
    hasAtLimit,
    t,
    onHost,
    idleRows,
    startedRows,
    workflowRows,
    botRows,
    userCommandsRolesRows,
  ])
}

export function useHarnessesSection(): SectionDef {
  const { t, i18n } = useTranslation('settings')
  const locale = i18n.resolvedLanguage ?? i18n.language
  const { hostId, useAgentsStore } = useHostScope()
  const onHarnessesSection = useViewStore(
    (s) => s.settings.open && s.settings.section === 'harnesses',
  )
  const resetKey = onHarnessesSection ? `harnesses@${hostId ?? ''}` : null
  const [missingQuery, setMissingQuery] = useState('')
  const [prevResetKey, setPrevResetKey] = useState(resetKey)
  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey)
    if (missingQuery !== '') setMissingQuery('')
  }
  const harnessMetaKey = useAgentsStore((s) =>
    harnessStatuses(s.order, s.byId)
      .map(
        (h) =>
          `${h.harnessId}\0${h.harnessName}\0${isHarnessInstalled(h) ? '1' : '0'}\0${
            h.update || h.cli?.update ? '1' : '0'
          }`,
      )
      .join('\n'),
  )
  const environment = useAgentsStore((s) => s.environment)

  return useMemo(() => {
    const items = harnessMetaKey
      ? harnessMetaKey.split('\n').map((line) => {
          const [harnessId, harnessName, installedFlag, updateFlag] = line.split('\0')
          return {
            harnessId: harnessId as HarnessId,
            harnessName: harnessName ?? '',
            installed: installedFlag === '1',
            hasUpdate: updateFlag === '1',
          }
        })
      : []
    const installed = sortHarnessesByName(
      items.filter((h) => h.installed),
      locale,
    )
    const missing = sortHarnessesByName(
      items.filter((h) => !h.installed),
      locale,
    )
    const trimmedQuery = missingQuery.trim()
    const filteringMissing = trimmedQuery.length > 0
    const matchedMissing = filteringMissing
      ? missing.filter((h) => matchesHarnessQuery(h, trimmedQuery))
      : missing
    const matchedMissingIds = new Set(matchedMissing.map((h) => h.harnessId))
    const groups = {
      installed: {
        id: 'installed',
        label: t('harnesses.groups.installed'),
        count: installed.length,
        actions: <HarnessUpdateCheck />,
      },
      missing: {
        id: 'missing',
        label: t('harnesses.groups.notInstalled'),
        count: filteringMissing ? `${matchedMissing.length} / ${missing.length}` : missing.length,
        actions: <HarnessMissingSearch value={missingQuery} onChange={setMissingQuery} />,
      },
    }
    const row = (item: (typeof items)[number], grp: GroupDef): RowDef => ({
      id: item.harnessId,
      setting: 'harnesses.installed',
      item: { name: item.harnessName },
      group: grp,
      layout: 'custom',
      render: () => <HarnessListItemById harnessId={item.harnessId} />,
      open: () => openHarnessSettings(item.harnessId),
    })
    // Filtered-out harnesses stay in section.rows as searchOnly so global Settings search still finds them.
    const missingRows: RowDef[] = missing.map((h) =>
      matchedMissingIds.has(h.harnessId)
        ? row(h, groups.missing)
        : { ...row(h, groups.missing), searchOnly: true, render: () => null },
    )
    if (missing.length > 0 && matchedMissing.length === 0) {
      missingRows.push({
        id: 'missing-no-matches',
        setting: 'harnesses.installed',
        unsearched: true,
        group: groups.missing,
        layout: 'custom',
        render: () => <p className="ui-ss-empty">{t('harnesses.noMatches')}</p>,
      })
    }
    return {
      id: 'harnesses',
      title: t('sections.harnesses'),
      description: t('pages.harnesses'),
      icon: PackageIcon,
      rows: [
        ...installed.map((h) => row(h, groups.installed)),
        ...missingRows,
        {
          id: 'environment',
          setting: 'harnesses.environment',
          description: environmentText(t, environment),
          searchOnly: true,
          render: () => null,
        },
      ],
      footer: <HarnessesFooter />,
      itemPage: (harnessId) => <HarnessPage harnessId={harnessId as HarnessId} />,
    }
  }, [harnessMetaKey, environment, locale, missingQuery, t])
}
