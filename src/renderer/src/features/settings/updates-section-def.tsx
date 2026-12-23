// Settings, Updates and About as data.

import { useMemo } from 'react'
import { InformationCircleIcon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { deriveBrowserExtensionUpdateOffer } from '@shared/browser-extension-updates'
import { isActionableManualSkipReason } from '@shared/fleet-updates'
import { skippedVersionOnOffer } from '@shared/updates'
import { useHostContext, useHostHas } from '@renderer/lib/host-features'
import { isWeb } from '@renderer/lib/platform'
import { useAppInfo } from '@renderer/lib/use-app-info'
import { useFleetCombinedView } from '@renderer/stores/fleet-updates'
import { useBrowserExtensionUpdatesStore } from '@renderer/stores/browser-extension-updates'
import { useSettingsStore } from '@renderer/stores/settings'
import { useUpdatesStore } from '@renderer/stores/updates'
import {
  AboutHero,
  AutomaticUpdates,
  AutoUpdateSafeExtensions,
  CheckAgentUpdates,
  ContactEmailText,
  CopyContactEmail,
  DownloadSource,
  FollowOnX,
  JoinWeChat,
  NewIssue,
  RefreshWebCache,
  ReleaseChannelRow,
} from './about-section'
import { UpdatesHero, UpdatesOverview } from './updates-section'
import { useCloudOffHere } from './use-cloud-off-here'
import { useGitHubOnly } from './use-github-only'
import type { RowDef, SectionDef } from './model'
import { group } from './section-group'

export function useUpdatesSection(): SectionDef {
  const { t } = useTranslation(['settings', 'updates'])
  const statusKind = useUpdatesStore((s) => s.status?.state.kind ?? null)
  const skipped = useUpdatesStore((s) => skippedVersionOnOffer(s.status) !== null)
  const fleet = useFleetCombinedView()
  const extUpdateStatus = useBrowserExtensionUpdatesStore((s) => s.status)
  const hasExtUpdate = !isWeb && deriveBrowserExtensionUpdateOffer(extUpdateStatus) !== null
  const updatable = useHostHas('updates')
  const githubOnly = useGitHubOnly()
  const cloudOffHere = useCloudOffHere()
  const onHost = useHostContext()
  // An older host does not know the switch, and refuses a change to it.
  const hasAgentChecks = useSettingsStore(
    (s) => typeof s.settings.updates.checkAgents === 'boolean',
  )

  const attentionCount = !isWeb
    ? fleet.combined.totalAttention +
      fleet.harnesses.counts.manual +
      fleet.summary.skippedNodes.filter(
        (n) => isActionableManualSkipReason(n.skipReason) && n.targetVersion,
      ).length
    : 0
  const availableCount = !isWeb
    ? fleet.combined.totalTriggerable + (hasExtUpdate ? 1 : 0)
    : (statusKind === 'available' || statusKind === 'ready') && !skipped
      ? 1
      : 0

  return useMemo(() => {
    const badge =
      attentionCount > 0 ? attentionCount : availableCount > 0 ? availableCount : undefined
    const badgeTone: 'attention' | 'info' | undefined =
      attentionCount > 0 ? 'attention' : availableCount > 0 ? 'info' : undefined

    const overview = group('updates-overview', t('settings:about.groups.updates'), {
      unlabeled: true,
      plain: true,
    })
    const preferences = group('updates-preferences', t('settings:about.groups.preferences'))

    return {
      id: 'updates',
      title: t('settings:sections.updates'),
      description: t('settings:pages.updates', onHost),
      icon: RefreshIcon,
      hero: <UpdatesHero />,
      ...(badge !== undefined ? { badge, badgeTone } : {}),
      ...(badge !== undefined
        ? {
            mark:
              attentionCount > 0
                ? t('settings:about.updates.summaryAttention', { count: attentionCount })
                : t('settings:about.updates.summaryAvailable', { count: availableCount }),
          }
        : {}),
      rows: [
        {
          id: 'update',
          setting: 'about.update',
          group: overview,
          layout: 'custom',
          render: () => <UpdatesOverview />,
        },
        ...(updatable === false || statusKind === 'off'
          ? []
          : ([
              {
                id: 'channel',
                setting: 'about.channel',
                group: preferences,
                layout: 'block',
                render: () => <ReleaseChannelRow />,
              },
              {
                id: 'automatic',
                setting: 'about.automatic',
                group: preferences,
                render: () => <AutomaticUpdates />,
              },
              {
                id: 'source',
                setting: 'about.source',
                description: cloudOffHere
                  ? t('settings:about.source.local')
                  : githubOnly
                    ? t('settings:about.source.githubDetail')
                    : t('settings:about.source.autoDetail'),
                group: preferences,
                render: () => <DownloadSource />,
              },
            ] satisfies RowDef[])),
        ...(hasAgentChecks
          ? ([
              {
                id: 'check-updates',
                setting: 'harnesses.check-updates',
                group: preferences,
                render: () => <CheckAgentUpdates />,
              },
            ] satisfies RowDef[])
          : []),
        {
          id: 'auto-update-safe-extensions',
          setting: 'about.auto-update-safe-extensions',
          group: preferences,
          render: () => <AutoUpdateSafeExtensions />,
        },
      ],
    }
  }, [
    attentionCount,
    availableCount,
    updatable,
    statusKind,
    cloudOffHere,
    githubOnly,
    hasAgentChecks,
    onHost,
    t,
  ])
}

export function useAboutSection(): SectionDef {
  const { t } = useTranslation('settings')
  const info = useAppInfo()
  return useMemo(() => {
    const web = group('web', t('about.groups.web'))
    const contact = group('contact', t('about.groups.contact'))
    return {
      id: 'about',
      title: t('sections.about'),
      description: t('pages.about'),
      icon: InformationCircleIcon,
      hero: <AboutHero info={info} />,
      rows: [
        ...(isWeb
          ? ([
              {
                id: 'web-cache',
                setting: 'about.web-cache',
                group: web,
                render: () => <RefreshWebCache />,
              },
            ] satisfies RowDef[])
          : []),
        {
          id: 'issues',
          setting: 'about.issues',
          group: contact,
          render: () => <NewIssue info={info} />,
        },
        {
          id: 'email',
          setting: 'about.email',
          rich: <ContactEmailText />,
          group: contact,
          render: () => <CopyContactEmail />,
        },
        { id: 'x', setting: 'about.x', group: contact, render: () => <FollowOnX /> },
        { id: 'wechat', setting: 'about.wechat', group: contact, render: () => <JoinWeChat /> },
        {
          id: 'github',
          setting: 'about.github',
          searchOnly: true,
          render: () => null,
        },
      ],
    }
  }, [info, t])
}
