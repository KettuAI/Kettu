// Settings, Appearance as data.

import { PaintBoardIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DEFAULT_SETTINGS,
  isKettuToolbarItem,
  isOwnSidebarPage,
  USER_FONT_ROLES,
} from '@shared/settings'
import { fullSidebarOrder } from '@shared/sidebar-pages'
import { syncsBundleIcon } from '@renderer/lib/app-icons'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { formatShortcut, isMac, isWeb, isWindows } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { toolbarItemThere, toolbarRow } from '@renderer/features/shell/toolbar-model'
import { pageRow } from '@renderer/features/sidebar/sidebar-pages'
import { AppIconTiles } from './app-icon-section'
import { EffortStyleSection } from './effort-style-section'
import { TrayIconSection } from './tray-icon-section'
import { TextCard } from './font-family'
import type { RowDef, SectionDef } from './model'
import {
  AlwaysOnTop,
  BackgroundMotion,
  NewSessionGlow,
  TrustInKettuLook,
  CloseSidePanelWithLastTab,
  ColorMode,
  PowerSaving,
  ReduceMotion,
  SidebarActivityTime,
  SidebarAutoFollow,
  SidebarHostBar,
  SidebarHover,
} from './appearance-controls'
import { CodeBlockExpand, CodeBlockWrap, ConversationWidth } from './conversation-controls'
import { levelsTranslate } from '@renderer/features/session/composer/level-name'
import { useSidebarPages } from '@renderer/features/slots/sidebar-slot'
import { useToolbarEntries, withOffered } from '@renderer/features/slots/toolbar-slot'
import { SidebarCard } from './sidebar-pages'
import { ToolbarCard } from './toolbar-settings'
import { ThemeRow } from './theme-section'
import { group } from './section-group'

export function useAppearanceSection(): SectionDef {
  const { t, i18n } = useTranslation('settings')
  const themeGroup = group('theme', t('appearance.groups.theme'))
  const motionGroup = group('motion', t('appearance.groups.motion'))
  const textGroup = group('text', t('appearance.groups.text'), {
    card: () => <TextCard />,
  })
  const conversation = group('conversation', t('appearance.groups.conversation'))
  const windowGroup = group('window', t('appearance.groups.window'))
  const toolbar = group('toolbar', t('appearance.groups.toolbar'), {
    description: t(
      isMac && !isWeb ? 'appearance.toolbar.description' : 'appearance.toolbar.descriptionBand',
    ),
    card: (rows) => <ToolbarCard rows={rows} />,
  })
  const sidebar = group('sidebar', t('appearance.groups.sidebar'), {
    card: (rows) => <SidebarCard rows={rows} />,
  })
  const sidebarOrder = useHostScope().useSettingsStore((s) => s.settings.appearance.sidebarOrder)
  const sidebarStyle = useHostScope().useSettingsStore(
    (s) => s.settings.appearance.sidebarStyle ?? DEFAULT_SETTINGS.appearance.sidebarStyle,
  )
  const pages = useSidebarPages()
  const shownPages = fullSidebarOrder(
    sidebarOrder,
    pages.map((page) => page.key),
  ).flatMap((key) => pages.find((page) => page.key === key) ?? [])
  const appearance = useHostScope().useSettingsStore((s) => s.settings.appearance)
  const buttons = useToolbarEntries()
  const { toolbarLeft, toolbarRight } = withOffered(appearance, buttons)
  const appIconDescription = t(
    isMac
      ? 'appearance.appIcon.description'
      : isWindows
        ? 'appearance.appIcon.descriptionWindows'
        : 'appearance.appIcon.descriptionLinux',
  )
  const trayIconGroupLabel = t(
    isMac
      ? 'appearance.groups.trayIconMac'
      : isWindows
        ? 'appearance.groups.trayIconWindows'
        : 'appearance.groups.trayIconLinux',
  )
  const trayIconDescription = t(
    isMac
      ? 'appearance.trayIcon.descriptionMac'
      : isWindows
        ? 'appearance.trayIcon.descriptionWindows'
        : 'appearance.trayIcon.descriptionLinux',
  )
  const zoomKeys = [formatShortcut('Mod+='), formatShortcut('Mod+-')] as const
  const zoomDescription = t('appearance.zoom.description', {
    zoomIn: zoomKeys[0],
    zoomOut: zoomKeys[1],
    mod: formatShortcut('Mod'),
  })
  const alwaysOnTopShortcut = useFormattedShortcut('toggleAlwaysOnTop')
  const alwaysOnTopDescription = t('appearance.alwaysOnTop.description', {
    shortcut: alwaysOnTopShortcut,
  })
  return {
    id: 'appearance',
    title: t('sections.appearance'),
    description: t('pages.appearance'),
    icon: PaintBoardIcon,
    rows: [
      {
        id: 'theme',
        setting: 'appearance.theme',
        group: themeGroup,
        layout: 'custom',
        render: () => <ThemeRow />,
      },
      {
        id: 'color-mode',
        setting: 'appearance.color-mode',
        group: themeGroup,
        render: () => <ColorMode />,
      },
      {
        id: 'trust-in-kettu-look',
        setting: 'appearance.trust-in-kettu-look',
        group: themeGroup,
        render: () => <TrustInKettuLook label={t('appearance.trustInKettuLook.name')} />,
      },
      {
        id: 'power-saving',
        setting: 'appearance.power-saving',
        group: motionGroup,
        render: () => <PowerSaving label={t('appearance.powerSaving.name')} />,
      },
      {
        id: 'reduce-motion',
        setting: 'appearance.reduce-motion',
        group: motionGroup,
        render: () => <ReduceMotion />,
      },
      {
        id: 'background-motion',
        setting: 'appearance.background-motion',
        group: motionGroup,
        render: () => <BackgroundMotion label={t('appearance.backgroundMotion.name')} />,
      },
      {
        id: 'new-session-glow',
        setting: 'appearance.new-session-glow',
        group: motionGroup,
        render: () => <NewSessionGlow label={t('appearance.newSessionGlow.name')} />,
      },
      {
        id: 'zoom',
        setting: 'appearance.zoom',
        description: zoomDescription,
        group: textGroup,
        render: () => null,
      },
      {
        id: 'ui-size',
        setting: 'appearance.ui-size',
        group: textGroup,
        render: () => null,
      },
      {
        id: 'text-size',
        setting: 'appearance.text-size',
        group: textGroup,
        render: () => null,
      },
      {
        id: 'code-size',
        setting: 'appearance.code-size',
        group: textGroup,
        render: () => null,
      },
      {
        id: 'code-ligatures',
        setting: 'appearance.code-ligatures',
        group: textGroup,
        render: () => null,
      },
      ...USER_FONT_ROLES.flatMap<RowDef>((role) => [
        {
          id: `font-${role}`,
          setting: `appearance.font-${role}` as const,
          group: textGroup,
          render: () => null,
        },
        {
          id: `font-${role}-cjk`,
          setting: `appearance.font-${role}-cjk` as const,
          group: textGroup,
          render: () => null,
        },
      ]),
      {
        id: 'font-family',
        setting: 'terminal.font-family',
        group: textGroup,
        render: () => null,
      },
      {
        id: 'font-size',
        setting: 'terminal.font-size',
        group: textGroup,
        render: () => null,
      },
      {
        id: 'effort-style',
        setting: 'appearance.effort-style',
        group: group('model-picker', t('appearance.groups.modelPicker'), {
          description: t('appearance.effortStyle.description'),
          plain: true,
        }),
        layout: 'custom',
        render: () => <EffortStyleSection />,
      },
      {
        id: 'effort-glow',
        setting: 'appearance.effort-glow',
        searchOnly: true,
        render: () => null,
      },
      ...(levelsTranslate(i18n.language)
        ? [
            {
              id: 'effort-translated',
              setting: 'appearance.effort-translated' as const,
              searchOnly: true,
              render: () => null,
            },
          ]
        : []),
      {
        id: 'app-icon',
        setting: 'appearance.app-icon',
        group: group('app-icon', t('appearance.groups.appIcon'), {
          description: appIconDescription,
          plain: true,
        }),
        layout: 'custom',
        render: () => <AppIconTiles />,
      },
      ...(!isWeb && syncsBundleIcon(appearance.appIcon)
        ? [
            {
              id: 'mac-sync-app-bundle-icon',
              setting: 'appearance.mac-sync-app-bundle-icon' as const,
              searchOnly: true,
              render: () => null,
            },
          ]
        : []),
      {
        id: 'tray-icon-style',
        setting: 'appearance.tray-icon-style',
        group: group('tray-icon', trayIconGroupLabel, {
          description: trayIconDescription,
          plain: true,
        }),
        layout: 'custom',
        render: () => <TrayIconSection />,
      },
      {
        id: 'tray-icon-color',
        setting: 'appearance.tray-icon-color',
        searchOnly: true,
        render: () => null,
      },
      {
        id: 'conversation-width',
        setting: 'appearance.conversation-width',
        group: conversation,
        render: () => <ConversationWidth />,
      },
      {
        id: 'code-block-wrap',
        setting: 'appearance.code-block-wrap',
        group: conversation,
        render: () => <CodeBlockWrap label={t('appearance.codeBlockWrap.name')} />,
      },
      {
        id: 'code-block-expand',
        setting: 'appearance.code-block-expand',
        group: conversation,
        render: () => <CodeBlockExpand label={t('appearance.codeBlockExpand.name')} />,
      },
      {
        id: 'always-on-top',
        setting: 'appearance.always-on-top',
        description: alwaysOnTopDescription,
        group: windowGroup,
        render: () => <AlwaysOnTop label={t('appearance.alwaysOnTop.name')} />,
      },
      // Drawn by the Toolbar card, which splits them into Left and Right sections.
      {
        id: toolbarRow('toggle'),
        setting: 'appearance.toolbar-toggle',
        group: toolbar,
        render: () => null,
      },
      {
        id: toolbarRow('history'),
        setting: 'appearance.toolbar-history',
        group: toolbar,
        render: () => null,
      },
      ...[...toolbarLeft, ...toolbarRight]
        .filter((item) => toolbarItemThere(item, buttons))
        .map((item): RowDef => ({
          id: toolbarRow(item),
          ...(isKettuToolbarItem(item)
            ? { setting: `appearance.toolbar-${item}` as const }
            : {
                setting: 'appearance.toolbar-plugin-buttons',
                item: {
                  name: buttons.get(item)?.label ?? '',
                  description: buttons.get(item)?.plugin.title,
                },
              }),
          group: toolbar,
          render: () => null,
        })),
      {
        id: 'sidebar-style',
        setting: 'appearance.sidebar-style',
        group: sidebar,
        render: () => null,
      },
      {
        id: 'sidebar-arrangement',
        setting: 'appearance.sidebar-arrangement',
        group: sidebar,
        render: () => null,
      },
      {
        id: 'sidebar-hover',
        setting: 'appearance.sidebar-hover',
        description:
          sidebarStyle === 'activity'
            ? t('appearance.sidebarHover.descriptionActivity')
            : undefined,
        group: sidebar,
        render: () => <SidebarHover label={t('appearance.sidebarHover.name')} />,
      },
      {
        id: 'sidebar-auto-follow',
        setting: 'appearance.sidebar-auto-follow',
        group: sidebar,
        render: () => <SidebarAutoFollow label={t('appearance.sidebarAutoFollow.name')} />,
      },
      {
        id: 'sidebar-activity-time',
        setting: 'appearance.sidebar-activity-time',
        group: sidebar,
        render: () => <SidebarActivityTime label={t('appearance.sidebarActivityTime.name')} />,
      },
      {
        id: 'sidebar-host-bar',
        setting: 'appearance.sidebar-host-bar',
        group: sidebar,
        render: () => <SidebarHostBar label={t('appearance.sidebarHostBar.name')} />,
      },
      {
        id: 'close-side-panel-with-last-tab',
        setting: 'appearance.close-side-panel-with-last-tab',
        group: sidebar,
        render: () => (
          <CloseSidePanelWithLastTab label={t('appearance.closeSidePanelWithLastTab.name')} />
        ),
      },
      // Drawn by the group's card, which puts them in the sidebar's order.
      ...shownPages.map(({ key, label, title, plugin }): RowDef => ({
        id: pageRow(key),
        ...(isOwnSidebarPage(key)
          ? { setting: `appearance.sidebar-${key}` as const }
          : {
              setting: 'appearance.sidebar-plugin-pages',
              item: { name: title ?? label, description: plugin?.title },
            }),
        group: sidebar,
        render: () => null,
      })),
    ],
  }
}
