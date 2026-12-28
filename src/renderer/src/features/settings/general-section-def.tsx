// Settings, General as data.

import { Settings02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isMac, isWeb, isWindows } from '@renderer/lib/platform'
import { useSettingsStore } from '@renderer/stores/settings'
import { CloudSwitchRow, MarketplaceCatalogRow, OtherConnections } from './cloud-section'
import { GroupNote } from './rows'
import { useLoginItemStatus } from './use-login-item'
import { sendKeyDescription } from './send-key-text'
import { systemHas, type RowDef, type SectionDef } from './model'
import {
  AutoCollapseAfterTurn,
  AutoExpandDepthChoice,
  AutoExpandToolsChoice,
  OutlineSummaries,
  RunningSend,
  SendKey,
  WebLinkPreviews,
  ThoughtExpandChoice,
} from './conversation-controls'
import { CloseWindowChoice, CloseWindowNote } from './close-window'
import { GeneralSwitch, Language, NewSessionListChoice, OpenAtLogin } from './general-controls'
import { WebLockAutoLockRow, WebLockPasswordRow } from './web-lock-section'
import { useWebLockStore } from '@renderer/stores/web-lock'
import { group } from './section-group'

export function useGeneralSection(): SectionDef {
  const { t } = useTranslation('settings')
  const input = group('input', t('general.groups.input'))
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  const runningSend = useSettingsStore((s) => s.settings.general.runningSend)
  // Devices reach the computer only while Kettu runs, so remote access keeps it running.
  const remoteOn = useSettingsStore((s) => s.settings.remote.enabled)
  const sessions = group('sessions', t('general.groups.sessions'), {
    note: systemHas('general.background') ? (
      remoteOn && <GroupNote>{t('general.background.lockedByRemote')}</GroupNote>
    ) : (
      <CloseWindowNote />
    ),
    noteFor: systemHas('general.background') ? 'background' : 'close-window',
  })
  const thread = group('thread', t('general.groups.thread'))
  const autoExpandTools = useSettingsStore((s) => s.settings.thread.autoExpandTools)
  const startup = group('startup', t('general.groups.startup'))
  const tray = group(
    'tray',
    t(
      isMac
        ? 'general.groups.menuBar'
        : isWindows
          ? 'general.groups.notificationArea'
          : 'general.groups.systemTray',
    ),
  )
  const trayIconLabel = t(
    isMac
      ? 'general.trayIcon.nameMac'
      : isWindows
        ? 'general.trayIcon.nameWindows'
        : 'general.trayIcon.nameLinux',
  )
  const cloud = group('cloud', t('general.groups.cloud'), {
    note: <GroupNote>{t('general.cloud.note')}</GroupNote>,
  })
  const cloudOn = useSettingsStore((s) => s.settings.cloud.enabled)
  const security = group('security', t('general.groups.security'))
  const webLockAvailable = useWebLockStore((s) => s.available)
  const webLockEnabled = useWebLockStore((s) => s.enabled)
  const { status: loginItem, refresh: refreshLoginItem } = useLoginItemStatus()
  const openAtLoginDescription = loginItem
    ? !loginItem.available
      ? t('general.openAtLogin.unavailable')
      : loginItem.requiresApproval
        ? t('general.openAtLogin.approval')
        : t('general.openAtLogin.description')
    : t('general.openAtLogin.description')
  return {
    id: 'general',
    title: t('sections.general'),
    description: t('pages.general'),
    icon: Settings02Icon,
    rows: [
      ...(isWeb && webLockAvailable
        ? ([
            {
              id: 'web-lock',
              setting: 'general.web-lock',
              group: security,
              render: () => <WebLockPasswordRow />,
            },
            ...(webLockEnabled
              ? ([
                  {
                    id: 'web-lock-timeout',
                    setting: 'general.web-lock-timeout',
                    group: security,
                    render: () => <WebLockAutoLockRow />,
                  },
                ] satisfies RowDef[])
              : []),
          ] satisfies RowDef[])
        : []),
      {
        id: 'language',
        setting: 'general.language',
        group: input,
        render: () => <Language />,
      },
      {
        id: 'send-key',
        setting: 'general.send-key',
        description: sendKeyDescription(t, sendKey),
        group: input,
        render: () => <SendKey />,
      },
      {
        id: 'running-send',
        setting: 'general.running-send',
        description: t(
          runningSend === 'quickReply'
            ? 'general.runningSend.descriptionQuickReply'
            : runningSend === 'steer'
              ? 'general.runningSend.descriptionSteer'
              : 'general.runningSend.descriptionQueue',
        ),
        group: input,
        render: () => <RunningSend />,
      },
      {
        id: 'new-session-list',
        setting: 'general.new-session-list',
        group: sessions,
        render: () => <NewSessionListChoice />,
      },
      {
        id: 'restore',
        setting: 'general.restore',
        group: sessions,
        render: () => (
          <GeneralSwitch field="restoreLastSession" label={t('general.restore.name')} />
        ),
      },
      {
        id: 'auto-resume-after-update',
        setting: 'general.auto-resume-after-update',
        group: sessions,
        render: () => (
          <GeneralSwitch
            field="autoResumeAfterUpdate"
            label={t('general.autoResumeAfterUpdate.name')}
          />
        ),
      },
      {
        id: 'confirm-quit',
        setting: 'general.confirm-quit',
        group: sessions,
        render: () => (
          <GeneralSwitch field="confirmQuitWhileRunning" label={t('general.confirmQuit.name')} />
        ),
      },
      {
        id: 'background',
        setting: 'general.background',
        group: sessions,
        render: () => (
          <GeneralSwitch
            field="background"
            label={t('general.background.name')}
            disabled={remoteOn}
          />
        ),
      },
      {
        id: 'close-window',
        setting: 'general.close-window',
        group: sessions,
        render: () => <CloseWindowChoice />,
      },
      {
        id: 'outline-summaries',
        setting: 'general.outline-summaries',
        group: thread,
        render: () => <OutlineSummaries label={t('general.outlineSummaries.name')} />,
      },
      {
        id: 'thought-expand',
        setting: 'general.thought-expand',
        group: thread,
        render: () => <ThoughtExpandChoice label={t('general.thoughtExpand.name')} />,
      },
      {
        id: 'auto-expand-tools',
        setting: 'general.auto-expand-tools',
        group: thread,
        render: () => <AutoExpandToolsChoice label={t('general.autoExpandTools.name')} />,
      },
      ...(autoExpandTools !== 'none'
        ? [
            {
              id: 'auto-expand-depth',
              setting: 'general.auto-expand-depth',
              group: thread,
              render: () => <AutoExpandDepthChoice label={t('general.autoExpandDepth.name')} />,
            } satisfies RowDef,
          ]
        : []),
      {
        id: 'auto-collapse-after-turn',
        setting: 'general.auto-collapse-after-turn',
        group: thread,
        render: () => <AutoCollapseAfterTurn label={t('general.autoCollapseAfterTurn.name')} />,
      },
      {
        id: 'web-link-previews',
        setting: 'general.web-link-previews',
        group: thread,
        render: () => <WebLinkPreviews label={t('general.webLinkPreviews.name')} />,
      },
      {
        id: 'open-at-login',
        setting: 'general.open-at-login',
        description: openAtLoginDescription,
        group: startup,
        layout: 'bare',
        render: (text) => (
          <OpenAtLogin
            text={text}
            label={t('general.openAtLogin.name')}
            status={loginItem}
            onRefresh={refreshLoginItem}
          />
        ),
      },
      {
        id: 'tray-icon',
        setting: 'general.tray-icon',
        group: tray,
        render: () => <GeneralSwitch field="trayIcon" label={trayIconLabel} />,
      },
      {
        id: 'cloud',
        setting: 'general.cloud',
        group: cloud,
        layout: 'custom',
        render: () => <CloudSwitchRow />,
      },
      ...(!cloudOn
        ? ([
            {
              id: 'marketplace-catalog',
              setting: 'general.marketplace-catalog',
              group: cloud,
              layout: 'custom',
              render: () => <MarketplaceCatalogRow />,
            },
          ] as const)
        : []),
      {
        id: 'other-connections',
        setting: 'general.other-connections',
        group: cloud,
        layout: 'block',
        render: (text) => <OtherConnections text={text} />,
      },
    ],
  }
}
