// 设置 › 云同步 分区定义 Hook（与 sync-section.tsx 组件文件拆分以符合 React Fast Refresh 规范）。

import { useEffect } from 'react'
import { CloudUploadIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isWeb } from '@renderer/lib/platform'
import {
  resolveSyncPageMode,
  shouldShowOnboardingBackendRow,
  shouldShowSyncRelayPushRow,
  useConfigSyncStore,
} from '@renderer/stores/config-sync'
import { lazyPart } from '@renderer/components/lazy-part'
import { Pill, SettingSwitch } from './controls'
import type { GroupDef, RowDef, SectionDef } from './model'

const SyncDialogsHost = lazyPart(() =>
  import('./sync-dialogs').then((m) => ({ default: m.SyncDialogsHost })),
)
import {
  SyncActionError,
  SyncAutoTrustHandoffRow,
  SyncBackendRow,
  SyncExecutableGateRow,
  SyncFreeHeroCard,
  SyncFreePluginBackendRow,
  SyncIncomingHandoffRow,
  SyncMasterKeyRow,
  SyncMasterStatusRow,
  SyncOnboardingHeroCard,
  SyncPausedItemsRow,
  SyncPendingConflictsRow,
  SyncPendingGateRow,
  SyncQuotaRow,
  SyncRelayPushRow,
  SyncRemoteBotBackupsRow,
  SyncResetVaultRow,
  SyncSnapshotsRow,
} from './sync-section'

function group(id: string, label: string, extra?: Omit<GroupDef, 'id' | 'label'>): GroupDef {
  return { id, label, ...extra }
}

const CORE_DOMAIN_LIST = [
  {
    key: 'settings',
    rowId: 'domain-settings',
    setting: 'sync.domain-settings',
    i18nKey: 'settings',
  },
  { key: 'themes', rowId: 'domain-themes', setting: 'sync.domain-themes', i18nKey: 'themes' },
  { key: 'skills', rowId: 'domain-skills', setting: 'sync.domain-skills', i18nKey: 'skills' },
  { key: 'mcp', rowId: 'domain-mcp', setting: 'sync.domain-mcp', i18nKey: 'mcp' },
  {
    key: 'workflows',
    rowId: 'domain-workflows',
    setting: 'sync.domain-workflows',
    i18nKey: 'workflows',
  },
  {
    key: 'commands-roles',
    rowId: 'domain-commands-roles',
    setting: 'sync.domain-commands-roles',
    i18nKey: 'commandsRoles',
  },
  { key: 'plugins', rowId: 'domain-plugins', setting: 'sync.domain-plugins', i18nKey: 'plugins' },
  { key: 'memory', rowId: 'domain-memory', setting: 'sync.domain-memory', i18nKey: 'memory' },
  { key: 'secrets', rowId: 'domain-secrets', setting: 'sync.domain-secrets', i18nKey: 'secrets' },
  {
    key: 'hosts-network',
    rowId: 'domain-hosts-network',
    setting: 'sync.domain-hosts-network',
    i18nKey: 'hostsNetwork',
  },
  {
    key: 'tasks-board',
    rowId: 'domain-tasks-board',
    setting: 'sync.domain-tasks-board',
    i18nKey: 'tasksBoard',
  },
  {
    key: 'client-prefs',
    rowId: 'domain-client-prefs',
    setting: 'sync.domain-client-prefs',
    i18nKey: 'clientPrefs',
  },
] as const

const OPTIONAL_DOMAIN_LIST = [
  {
    key: 'botPersonas',
    rowId: 'opt-bot-personas',
    setting: 'sync.opt-bot-personas',
    i18nKey: 'botPersonas',
  },
  { key: 'routines', rowId: 'opt-routines', setting: 'sync.opt-routines', i18nKey: 'routines' },
  {
    key: 'sshBookmarks',
    rowId: 'opt-ssh-bookmarks',
    setting: 'sync.opt-ssh-bookmarks',
    i18nKey: 'sshBookmarks',
  },
  {
    key: 'modelProviders',
    rowId: 'opt-model-providers',
    setting: 'sync.opt-model-providers',
    i18nKey: 'modelProviders',
  },
] as const

/** 设置 › 云同步 分区定义 Hook。 */
export function useSyncSection(): SectionDef {
  const { t } = useTranslation('settings')
  const state = useConfigSyncStore((s) => s.state)
  const busy = useConfigSyncStore((s) => s.busy)
  const refresh = useConfigSyncStore((s) => s.refresh)
  const setDomainEnabled = useConfigSyncStore((s) => s.setDomainEnabled)
  const setBotPersonasBackupOnly = useConfigSyncStore((s) => s.setBotPersonasBackupOnly)

  useEffect(() => {
    void refresh()
  }, [refresh])

  const mode = resolveSyncPageMode(state)
  const base = {
    id: 'sync' as const,
    title: t('sections.sync'),
    description: t('pages.sync'),
    icon: CloudUploadIcon,
  }

  // ---- 形态一：Free 或未登录态
  if (mode === 'free') {
    const heroGroup = group('free-hero', t('sync.free.heroGroup'), {
      unlabeled: true,
      card: () => (
        <>
          <SyncFreeHeroCard />
          <SyncDialogsHost />
        </>
      ),
    })
    const freeOptionsGroup = group('free-options', t('sync.free.availableGroup'))
    const rows: RowDef[] = [
      {
        id: 'sync-master',
        setting: 'sync.master',
        group: heroGroup,
        render: () => null,
      },
      {
        id: 'backend',
        setting: 'sync.backend',
        group: freeOptionsGroup,
        layout: 'custom',
        render: () => <SyncFreePluginBackendRow />,
      },
    ]
    return { ...base, rows }
  }

  // ---- 形态二：Pro 或已选定第三方存储后端插件的首次开启引导态
  if (mode === 'onboarding') {
    const heroGroup = group('onboarding-hero', t('sync.onboarding.heroGroup'), {
      unlabeled: true,
      card: () => (
        <>
          <SyncOnboardingHeroCard />
          <SyncDialogsHost />
        </>
      ),
    })
    const showBackendPicker = shouldShowOnboardingBackendRow(state)
    const backendGroup = group('backend', t('sync.backend.group'), {
      description: t('sync.backend.description'),
    })
    const howKeyWorksGroup = group('how-key-works', t('sync.onboarding.howKeyGroup'))
    const rows: RowDef[] = [
      {
        id: 'sync-master',
        setting: 'sync.master',
        group: heroGroup,
        render: () => null,
      },
      ...(showBackendPicker
        ? [
            {
              id: 'backend',
              setting: 'sync.backend',
              group: backendGroup,
              layout: 'custom' as const,
              render: () => <SyncBackendRow />,
            } satisfies RowDef,
          ]
        : []),
      {
        id: 'master-key',
        setting: 'sync.master-key',
        group: howKeyWorksGroup,
        layout: 'custom',
        render: () => (
          <div className="ui-sg-row">
            <span className="ui-sg-label">
              <b>{t('sync.onboarding.way1Title')}</b>
              <small>{t('sync.onboarding.way1Desc')}</small>
            </span>
            <span className="ui-sg-control">
              <Pill>{t('sync.onboarding.way1Badge')}</Pill>
            </span>
          </div>
        ),
      },
      {
        id: 'recovery-key',
        setting: 'sync.recovery-key',
        group: howKeyWorksGroup,
        layout: 'custom',
        render: () => (
          <div className="ui-sg-row">
            <span className="ui-sg-label">
              <b>{t('sync.onboarding.way2Title')}</b>
              <small>{t('sync.onboarding.way2Desc')}</small>
            </span>
            <span className="ui-sg-control">
              <Pill>{t('sync.onboarding.way2Badge')}</Pill>
            </span>
          </div>
        ),
      },
    ]
    return { ...base, rows }
  }

  // ---- 形态三：Pro（或已配置第三方后端）正常开启态
  const statusGroup = group('status', t('sync.status.group'), {
    unlabeled: true,
    note: <SyncDialogsHost />,
  })
  const hasPendingGate = (state?.pendingApprovals.length ?? 0) > 0
  const hasConflicts = (state?.conflicts.length ?? 0) > 0
  const hasPausedItems = (state?.pausedItems?.length ?? 0) > 0
  const hasIncomingHandoff =
    state?.handoff?.direction === 'incoming' && state.handoff.status === 'pending'
  const pendingGroup = group('pending', t('sync.pending.group'), {
    description: t('sync.pending.description'),
  })
  const coreGroup = group('core-domains', t('sync.core.group'), {
    count: CORE_DOMAIN_LIST.length,
    description: t('sync.core.description'),
  })
  const optionalGroup = group('optional-domains', t('sync.optional.group'), {
    description: t('sync.optional.description'),
  })
  const cryptoGroup = group('crypto', t('sync.crypto.group'), {
    description: t('sync.crypto.description'),
  })
  const backendGroup = group('backend', t('sync.backend.group'), {
    description: t('sync.backend.description'),
  })
  const dangerGroup = group('danger', t('sync.danger.group'))

  const rows: RowDef[] = [
    {
      id: 'sync-master',
      setting: 'sync.master',
      group: statusGroup,
      layout: 'custom',
      render: () => <SyncMasterStatusRow />,
    },
    {
      id: 'sync-quota',
      setting: 'sync.quota',
      group: statusGroup,
      layout: 'custom',
      render: () => <SyncQuotaRow />,
    },
    ...(hasPendingGate
      ? [
          {
            id: 'pending-gate',
            setting: 'sync.pending-gate',
            group: pendingGroup,
            layout: 'custom' as const,
            render: () => <SyncPendingGateRow />,
          } satisfies RowDef,
        ]
      : []),
    ...(hasConflicts || hasPausedItems
      ? [
          {
            id: 'pending-conflicts',
            setting: 'sync.pending-conflicts',
            group: pendingGroup,
            layout: 'custom' as const,
            render: () => (
              <>
                <SyncPendingConflictsRow />
                <SyncPausedItemsRow />
              </>
            ),
          } satisfies RowDef,
        ]
      : []),
    ...(hasIncomingHandoff
      ? [
          {
            id: 'incoming-handoff',
            setting: 'sync.master-key',
            group: pendingGroup,
            layout: 'custom' as const,
            render: () => <SyncIncomingHandoffRow />,
          } satisfies RowDef,
        ]
      : []),
    ...CORE_DOMAIN_LIST.map((item): RowDef => ({
      id: item.rowId,
      setting: item.setting,
      group: coreGroup,
      render: () => (
        <>
          <SyncActionError target={`domain:${item.key}`} />
          <SettingSwitch
            label={t(`sync.core.${item.i18nKey}.name`)}
            checked={state?.coreDomains[item.key] ?? true}
            disabled={busy === `domain:${item.key}`}
            onChange={(next) => void setDomainEnabled(item.key, next).catch(() => {})}
          />
        </>
      ),
    })),
    ...OPTIONAL_DOMAIN_LIST.flatMap((item): RowDef[] => {
      const mainRow: RowDef = {
        id: item.rowId,
        setting: item.setting,
        group: optionalGroup,
        render: () => (
          <>
            <SyncActionError target={`domain:${item.key}`} />
            <SettingSwitch
              label={t(`sync.optional.${item.i18nKey}.name`)}
              checked={state?.optionalDomains[item.key] ?? false}
              disabled={busy === `domain:${item.key}`}
              onChange={(next) => void setDomainEnabled(item.key, next).catch(() => {})}
            />
          </>
        ),
      }
      if (item.key !== 'botPersonas' || !(state?.optionalDomains.botPersonas ?? false)) {
        return [mainRow]
      }
      const rowsForBots: RowDef[] = [
        mainRow,
        {
          id: 'bot-personas-backup-only',
          setting: 'sync.bot-personas-backup-only',
          group: optionalGroup,
          render: () => (
            <>
              <SyncActionError target="bot-personas-backup-only" />
              <SettingSwitch
                label={t('sync.optional.botPersonasBackupOnly.name')}
                checked={state?.botPersonasBackupOnly ?? false}
                disabled={busy === 'bot-personas-backup-only'}
                onChange={(next) => void setBotPersonasBackupOnly(next).catch(() => {})}
              />
            </>
          ),
        },
      ]
      if ((state?.remoteBotBackups?.length ?? 0) > 0) {
        rowsForBots.push({
          id: 'remote-bot-backups',
          setting: 'sync.opt-bot-personas',
          group: optionalGroup,
          layout: 'custom',
          render: () => <SyncRemoteBotBackupsRow />,
        })
      }
      return rowsForBots
    }),
    ...(!isWeb
      ? [
          {
            id: 'master-key',
            setting: 'sync.master-key',
            group: cryptoGroup,
            layout: 'custom' as const,
            render: () => <SyncMasterKeyRow />,
          } satisfies RowDef,
        ]
      : []),
    {
      id: 'auto-trust-handoff',
      setting: 'sync.auto-trust-handoff',
      group: cryptoGroup,
      layout: 'custom',
      render: () => <SyncAutoTrustHandoffRow />,
    },
    {
      id: 'require-executable-gate',
      setting: 'sync.require-executable-gate',
      group: cryptoGroup,
      layout: 'custom',
      render: () => <SyncExecutableGateRow />,
    },
    ...(!isWeb
      ? [
          {
            id: 'snapshots',
            setting: 'sync.snapshots',
            group: cryptoGroup,
            layout: 'custom' as const,
            render: () => <SyncSnapshotsRow />,
          } satisfies RowDef,
        ]
      : []),
    {
      id: 'backend',
      setting: 'sync.backend',
      group: backendGroup,
      layout: 'custom',
      render: () => <SyncBackendRow />,
    },
    ...(!isWeb && shouldShowSyncRelayPushRow(state)
      ? [
          {
            id: 'relay-push',
            setting: 'sync.relay-push',
            group: backendGroup,
            layout: 'custom' as const,
            render: () => <SyncRelayPushRow />,
          } satisfies RowDef,
        ]
      : []),
    ...(!isWeb
      ? [
          {
            id: 'reset-vault',
            setting: 'sync.reset-vault',
            group: dangerGroup,
            layout: 'custom' as const,
            render: () => <SyncResetVaultRow />,
          } satisfies RowDef,
        ]
      : []),
  ]

  return { ...base, rows }
}
