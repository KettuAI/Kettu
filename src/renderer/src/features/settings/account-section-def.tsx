// Settings, Account and Usage as data.

import { PieChartIcon, UserCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { useHostContext } from '@renderer/lib/host-features'
import { agentName } from '@renderer/stores/agents'
import { useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { GroupNote } from './rows'
import {
  AccountNote,
  AccountRow,
  DeviceUsage,
  PointsBalance,
  StorageUsage,
  SubscriptionState,
} from './account-section'
import type { RowDef, SectionDef } from './model'
import {
  ClearRecord,
  FromComputer,
  LogRow,
  SidebarEnd,
  SyncLogs,
  TokenUnitChoice,
  TurnUsageDisplayChoice,
} from './usage-section'
import { group } from './section-group'

export function useAccountSection(): SectionDef {
  const { t } = useTranslation('settings')
  const status = useAccountStore((s) => s.status)
  const signedIn = status?.state === 'signed-in' ? status : null
  const card = group('account', t('account.name'), {
    unlabeled: true,
    note: signedIn?.plainText && <GroupNote>{t('account.plainText')}</GroupNote>,
  })
  const rows: RowDef[] = [
    {
      id: 'account',
      setting: 'account.account',
      // Not the email, which search results would show past Hide account.
      description: signedIn ? null : undefined,
      group: card,
      layout: 'custom',
      render: () => <AccountRow />,
    },
  ]
  const plan = signedIn?.plan
  const usage = signedIn?.usage
  if (plan && usage) {
    rows.push(
      {
        id: 'devices',
        setting: 'account.devices',
        group: card,
        render: () => <DeviceUsage plan={plan} usage={usage} />,
      },
      {
        id: 'storage',
        setting: 'account.storage',
        group: card,
        render: () => <StorageUsage plan={plan} usage={usage} />,
      },
    )
  }
  const points = signedIn?.points
  if (signedIn && points != null) {
    rows.push({
      id: 'points',
      setting: 'account.points',
      group: card,
      render: () => <PointsBalance points={points} url={signedIn.pointsUrl} />,
    })
  }
  if (signedIn && signedIn.subscription !== 'none') {
    rows.push({
      id: 'subscription',
      setting: 'account.subscription',
      group: card,
      render: () => <SubscriptionState status={signedIn.subscription} />,
    })
  }
  return {
    id: 'account',
    title: t('sections.account'),
    description: t('pages.account'),
    icon: UserCircleIcon,
    rows,
    ...(signedIn ? {} : { footer: <AccountNote /> }),
  }
}

export function useUsageSection(): SectionDef {
  const { t } = useTranslation('usage')
  const onHost = useHostContext()
  const { hostId, useAgentsStore, useSettingsStore, useUsageStore } = useHostScope()
  const fromComputer = useSettingsStore((s) => s.settings.usage.fromComputer)
  // Strings only: the status is a new object at every step of a scan.
  const logIds = useUsageStore(useShallow((s) => (s.status?.logs ?? []).map((log) => log.agentId)))
  const logPlaces = useUsageStore(
    useShallow((s) => (s.status?.logs ?? []).map((log) => log.locations.join(' '))),
  )
  const logLiveNames = useAgentsStore(useShallow((s) => logIds.map((id) => s.byId[id]?.name ?? '')))
  const sources = group('sources', t('settings.groups.sources'))
  const rows: RowDef[] = [
    {
      id: 'from-computer',
      setting: 'usage.from-computer',
      params: onHost,
      group: sources,
      render: () => <FromComputer />,
    },
  ]
  if (fromComputer) {
    const logGroup = group('logs', t('settings.groups.logs'), {
      count: logIds.length,
      actions: <SyncLogs />,
    })
    rows.push(
      ...logIds.map((agentId, i): RowDef => ({
        id: `logs-${agentId}`,
        setting: 'usage.logs',
        item: {
          name: logLiveNames[i] || agentName(agentId, hostId),
          description: logPlaces[i] ?? '',
        },
        group: logGroup,
        layout: 'custom',
        render: () => <LogRow agentId={agentId} />,
      })),
    )
  }
  const display = group('display', t('settings.groups.display'))
  rows.push(
    {
      id: 'sidebar',
      setting: 'usage.sidebar',
      group: display,
      render: () => <SidebarEnd />,
    },
    {
      id: 'token-unit',
      setting: 'usage.token-unit',
      group: display,
      render: () => <TokenUnitChoice />,
    },
    {
      id: 'turn-display',
      setting: 'usage.turn-display',
      group: display,
      render: () => <TurnUsageDisplayChoice />,
    },
    {
      id: 'clear-record',
      setting: 'usage.clear-record',
      group: group('danger', t('settings.groups.danger')),
      render: () => <ClearRecord />,
    },
  )
  return {
    id: 'usage',
    title: t('settings.title'),
    description: t('settings.description'),
    icon: PieChartIcon,
    rows,
  }
}
