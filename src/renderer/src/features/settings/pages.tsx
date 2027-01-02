import { useMemo, type ReactNode } from 'react'
import {
  BotIcon,
  ComputerPhoneSyncIcon,
  ComputerTerminal01Icon,
  Cursor01Icon,
  Globe02Icon,
  HardDriveIcon,
  LayoutLeftIcon,
  Shield01Icon,
  SquareLock02Icon,
  WorkflowSquare03Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { useCloudOff } from '@renderer/lib/cloud'
import { useHostContext } from '@renderer/lib/host-features'
import { useHostPlatform } from '@renderer/lib/host-platform'
import { isWeb } from '@renderer/lib/platform'
import { useSettingsStore } from '@renderer/stores/settings'
import { openSettingsItem, type SettingsSection } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import type { Platform } from '@shared/platform'
import type { SettingId } from '@shared/settings-catalog'
import { useAdvancedSection } from './advanced-section'
import { useComputerUseSection } from './computer-section'
import { useDevicesSection } from './devices-section'
import { useMemorySection } from './memory-section'
import { useMigrationSection } from './migration-section'
import { HOST_SECTIONS } from './host-sections'
import { entryText, systemHas, type GroupDef, type RowDef, type SectionDef } from './model'
import { useProjectConfigSection } from './project-config-section'
import { useProvidersSection } from './providers/providers-section'
import { useRolesSection } from './roles/roles-section'
import { PartPage } from './part-page'
import { ItemLine, ItemRow } from './rows'
import { useRemoteSection } from './remote-section-def'
import { useAboutSection, useUpdatesSection } from './updates-section-def'
import { useAccountSection, useUsageSection } from './account-section-def'
import { useAgentsSection, useHarnessesSection } from './agents-section-def'
import { useAppearanceSection } from './appearance-section-def'
import { useArchivedSection } from './archived-section-def'
import { useArtifactsSection } from './artifacts-section-def'
import { useBrowserSection } from './browser-section-def'
import { useConversationSection } from './conversation-section-def'
import { useGeneralSection } from './general-section-def'
import { useGitSection, useTerminalSection } from './terminal-section-def'
import { useHostsSection } from './hosts-section-def'
import { useNotificationsSection } from './notifications-section-def'
import { useSharingSection } from './sharing-section-def'
import { useShortcutsSection } from './shortcuts-section'
import { useSshServersSection } from './ssh-servers/ssh-servers-section'
import { useSyncSection } from './sync-section-def'
import { BotMcpToolGrants } from './bot-mcp-tools'
import { useSystemPermissionsSection } from './system-permissions-section'

/** The rows with these ids, in this order. */
function take(section: SectionDef | null | undefined, ids: readonly string[]): RowDef[] {
  if (!section) return []
  return ids.flatMap((id) => section.rows.filter((row) => row.id === id))
}

/** The rows without these ids. */
function without(section: SectionDef | null | undefined, ids: readonly string[]): RowDef[] {
  return section ? section.rows.filter((row) => !ids.includes(row.id)) : []
}

function under(group: GroupDef, rows: RowDef[]): RowDef[] {
  return rows.map((row) => ({ ...row, group }))
}

/**
 * A part's rows headed by its name: its first group takes the label, keeping what else it draws,
 * as a part's own page had its title over that group.
 */
function headed(rows: RowDef[], id: string, label: string, description?: ReactNode): RowDef[] {
  const first = rows[0]?.group
  return rows.map((row) =>
    row.group === undefined || (first !== undefined && row.group.id === first.id)
      ? {
          ...row,
          group: {
            ...(row.group ?? { id }),
            label,
            unlabeled: false,
            ...(description ? { description } : {}),
          },
        }
      : row,
  )
}

/** Rows of this computer's own, gathered into a host's section. */
function here(rows: RowDef[]): RowDef[] {
  return rows.map((row) => ({ ...row, here: true }))
}

/**
 * A part's lead and its state line, as rows: on a page of its own they are its hero and footer,
 * and a section that takes the part in draws them before and after its rows.
 */
function edge(section: SectionDef | null | undefined, which: 'hero' | 'footer'): RowDef[] {
  const shown = section?.[which]
  const setting = section?.rows[0]?.setting
  if (!section || !shown || !setting) return []
  const id = `${section.id}-${which}`
  return [
    {
      id,
      setting,
      unsearched: true,
      group: { id, label: section.title, unlabeled: true, plain: true },
      render: () => shown,
    },
  ]
}

/** A part as a section takes it in: its rows, then its state line. */
function part(section: SectionDef | null | undefined, rows?: RowDef[]): RowDef[] {
  if (!section) return []
  return [...(rows ?? section.rows), ...edge(section, 'footer')]
}

/** A part that is a page of its own inside a section: search finds its rows and opens it there. */
function pageRows(page: SettingsSection, section: SectionDef | null | undefined): RowDef[] {
  if (!section) return []
  return section.rows.map((row) => ({
    ...row,
    searchOnly: true,
    open: () => openSettingsItem(page, section.id),
  }))
}

/** A row that opens a part's own page, with the part's mark. */
function linkRow(
  id: string,
  setting: SettingId,
  page: SettingsSection,
  target: SectionDef,
  group?: GroupDef,
): RowDef {
  return {
    id,
    setting,
    ...(group ? { group } : {}),
    layout: 'custom',
    render: () => {
      const text = entryText(setting)
      return (
        <ItemRow
          item={id}
          label={text.name}
          tile={<Icon icon={target.icon} size={20} />}
          name={text.name}
          onOpen={() => openSettingsItem(page, target.id)}
        >
          {text.description && <ItemLine wrap>{text.description}</ItemLine>}
        </ItemRow>
      )
    },
  }
}

/**
 * A section made of parts: its own rows, the item pages of every part (`part:item`, or the part
 * itself for one that is a page of its own), and the update mark of any of them.
 */
function joined(
  base: Pick<SectionDef, 'id' | 'title' | 'description' | 'icon'> &
    Partial<Pick<SectionDef, 'hero' | 'footer'>>,
  rows: RowDef[],
  parts: readonly (SectionDef | null | undefined)[],
  pages: readonly (SectionDef | null | undefined)[] = [],
): SectionDef {
  const own = parts.find((p) => p?.id === base.id) ?? null
  const marks = parts.flatMap((p) => (p?.mark ? [p.mark] : []))
  const page: SectionDef = {
    ...base,
    rows,
    ...(marks.length > 0 ? { mark: marks.join(' · ') } : {}),
  }
  page.itemPage = (item) => {
    for (const sub of pages) if (sub && item === sub.id) return <PartPage page={page} part={sub} />
    for (const p of parts) {
      if (!p || p === own || !p.itemPage) continue
      const prefix = `${p.id}:`
      if (item.startsWith(prefix)) return p.itemPage(item.slice(prefix.length))
    }
    return own?.itemPage?.(item) ?? null
  }
  return page
}

/**
 * The parts that belong to this client. Read outside the host the picker chose, so they always
 * show this computer's own.
 */
export function useClientParts() {
  const cloudOff = useCloudOff()
  const webHasConfigSync = useWebHostStore((s) => s.info?.configSync !== false)
  const general = useGeneralSection()
  const appearance = useAppearanceSection()
  const notifications = useNotificationsSection()
  const shortcuts = useShortcutsSection()
  const account = useAccountSection()
  const sync = useSyncSection()
  const browser = useBrowserSection()
  const hosts = useHostsSection()
  const devices = useDevicesSection()
  const updates = useUpdatesSection()
  const about = useAboutSection()
  const showSync = !isWeb || webHasConfigSync
  return useMemo(
    () => ({
      cloudOff,
      showSync,
      general,
      appearance,
      notifications,
      shortcuts,
      account,
      sync,
      browser,
      hosts,
      devices,
      updates,
      about,
    }),
    [
      cloudOff,
      showSync,
      general,
      appearance,
      notifications,
      shortcuts,
      account,
      sync,
      browser,
      hosts,
      devices,
      updates,
      about,
    ],
  )
}

export type ClientParts = ReturnType<typeof useClientParts>

/**
 * The clusters without the rows the set computer's system lacks, by the catalog's rule: for a
 * host's section the host's system, and this computer's for everything else.
 */
function onTheirSystems(clusters: SectionDef[][], host: Platform): SectionDef[][] {
  return clusters.map((cluster) =>
    cluster.map((section) => {
      const ofHost = HOST_SECTIONS.has(section.id)
      const rows = section.rows.filter((row) =>
        ofHost && !row.here && !row.ofWindow
          ? systemHas(row.setting, host)
          : systemHas(row.setting),
      )
      return rows.length === section.rows.length ? section : { ...section, rows }
    }),
  )
}

/**
 * Settings' sections, in clusters: this client's, the host's, then Updates & About. Each section
 * gathers the parts that set one thing, so the rows of a former section keep their own hooks. Read
 * under the host the picker chose, as the host's parts are.
 */
export function useSettingsSections(client: ClientParts): SectionDef[][] {
  const { t } = useTranslation(['settings', 'updates'])
  const onHost = useHostContext()
  const {
    cloudOff,
    showSync,
    general,
    appearance,
    notifications,
    shortcuts,
    account,
    sync,
    browser,
    hosts,
    devices,
    updates,
    about,
  } = client
  const conversation = useConversationSection()
  const remote = useRemoteSection()
  const agents = useAgentsSection()
  const roles = useRolesSection()
  const harnesses = useHarnessesSection()
  const providers = useProvidersSection()
  const memory = useMemorySection()
  const migration = useMigrationSection()
  const usage = useUsageSection()
  const git = useGitSection()
  const terminal = useTerminalSection()
  const sshServers = useSshServersSection()
  const computerUse = useComputerUseSection()
  const systemPermissions = useSystemPermissionsSection()
  const projectConfig = useProjectConfigSection()
  const archived = useArchivedSection()
  const artifacts = useArtifactsSection()
  const sharing = useSharingSection()
  const advanced = useAdvancedSection()
  const rememberedSiteCount = useSettingsStore(
    (s) => Object.keys(s.settings.thread.alwaysOpenIn).length,
  )
  const imageSiteCount = useSettingsStore((s) => s.settings.thread.autoLoadImagesFrom?.length ?? 0)

  const hostSystem = useHostPlatform()
  const clusters = useMemo(() => {
    const group = (
      id: string,
      label: string,
      extra?: Omit<GroupDef, 'id' | 'label'>,
    ): GroupDef => ({
      id,
      label,
      ...extra,
    })

    // ---- This client
    const generalPage: SectionDef = {
      ...general,
      rows: [
        ...take(general, ['web-lock', 'web-lock-timeout']),
        ...under(group('language', t('general.groups.language')), take(general, ['language'])),
        ...under(
          group('startup', t('general.groups.startup')),
          take(general, ['open-at-login', 'restore', 'auto-resume-after-update']),
        ),
        ...under(
          // Keeps the note on what remote access and the tray icon rule out.
          {
            ...general.rows.find((r) => r.id === 'close-window')?.group,
            id: 'window',
            label: t('general.groups.window'),
          },
          [
            ...take(appearance, ['always-on-top']),
            ...take(general, ['background', 'close-window', 'confirm-quit']),
          ],
        ),
      ],
    }

    const isLayoutRow = (row: RowDef) => row.group?.id === 'sidebar' || row.group?.id === 'toolbar'

    const trayRow = take(general, ['tray-icon']).map((row) => ({
      ...row,
      searchOnly: true,
    }))
    const trayStyle = appearance.rows.find((r) => r.id === 'tray-icon-style')
    const appearancePage: SectionDef = {
      ...appearance,
      rows: appearance.rows.flatMap((row) => {
        if (
          isLayoutRow(row) ||
          ['conversation-width', 'code-block-wrap', 'code-block-expand', 'always-on-top'].includes(
            row.id,
          )
        ) {
          return []
        }
        if (row.id === 'tray-icon-style' && trayStyle?.group) {
          return [...under(trayStyle.group, trayRow), row]
        }
        return [row]
      }),
    }

    const layoutPage: SectionDef = {
      id: 'layout',
      title: t('sections.layout'),
      description: t('pages.layout'),
      icon: LayoutLeftIcon,
      rows: [
        ...appearance.rows.filter((row) => row.group?.id === 'sidebar'),
        ...appearance.rows.filter((row) => row.group?.id === 'toolbar'),
      ],
    }

    const display = group('display', t('conversation.groups.display'))
    const composer = conversation.rows.find((r) => r.id === 'restore-prompt-on-cancel')?.group
    const conversationPage: SectionDef = {
      ...conversation,
      rows: [
        ...(composer
          ? under(composer, [
              ...take(general, ['send-key', 'running-send']),
              ...take(conversation, ['restore-prompt-on-cancel', 'restore-attachments-on-cancel']),
              ...take(general, ['new-session-list']),
              ...take(conversation, [
                'indicators',
                'model-line',
                'model-line-source',
                'prompt-suggestions',
              ]),
            ])
          : []),
        ...under(display, [
          ...take(general, ['thought-expand']),
          ...take(conversation, ['thinking-translation-model', 'auto-translate-thoughts']),
          ...take(general, [
            'auto-expand-tools',
            'auto-expand-depth',
            'auto-collapse-after-turn',
            'outline-summaries',
          ]),
          ...take(conversation, ['reply-cards', 'table-cards']),
          ...take(general, ['web-link-previews']),
          ...take(appearance, ['conversation-width', 'code-block-wrap', 'code-block-expand']),
        ]),
        ...take(conversation, [
          'session-titles',
          'session-title-constraints',
          'localize-upstream-titles',
          'board-placement',
          'auto-hide-floating-board',
          'new-session-board',
          'question-layout',
          'guided-questions',
          'archive-inactive',
        ]),
      ],
    }

    // Pushing sync through the relay is controlled inside Remote control › Relay.
    const isRelayPush = (row: RowDef) => row.id === 'relay-push' && row.group?.id === 'backend'
    const syncPage: SectionDef = { ...sync, rows: sync.rows.filter((row) => !isRelayPush(row)) }

    const storageGroup = group('cloud-storage', t('account.groups.storage'))
    const accountPage = joined(
      {
        id: 'account',
        title: account.title,
        description: account.description,
        icon: account.icon,
      },
      [
        ...(cloudOff ? [] : without(account, ['storage'])),
        ...(cloudOff ? [] : under(storageGroup, take(account, ['storage']))),
        ...(cloudOff ? [] : edge(account, 'footer')),
        ...take(general, ['cloud', 'marketplace-catalog', 'other-connections']),
        ...(showSync
          ? [
              linkRow(
                'sync',
                'account.sync',
                'account',
                sync,
                group('sync', t('sections.sync'), { unlabeled: true }),
              ),
              ...pageRows('account', syncPage),
            ]
          : []),
      ],
      [account],
      showSync ? [syncPage] : [],
    )

    const isBrowserSiteRow = (row: RowDef) =>
      ['allowed-sites', 'remembered-sites', 'risky-links', 'image-sites'].includes(row.id) ||
      row.id.startsWith('site-')

    const browserPage: SectionDef = {
      ...browser,
      rows: browser.rows.filter((row) => row.id !== 'proxy' && !isBrowserSiteRow(row)),
    }

    // ---- The host's
    const remotePage = joined(
      {
        id: 'remote',
        title: remote.title,
        description: remote.description,
        icon: ComputerPhoneSyncIcon,
      },
      part(remote),
      [remote],
    )

    const defaultGroup = group('sessions', t('agents.groups.default'))
    const started = agents.rows.find((r) => r.id === 'started-working')?.group
    const agentListRows = agents.rows.filter((r) => r.group?.id === 'agents')
    const startedRows = agents.rows.filter((r) => r.id.startsWith('started-'))
    const idleRows = agents.rows.filter((r) => r.group?.id === 'idle-sessions')
    const userCommandsRows = agents.rows.filter((r) => r.id === 'user-commands')
    const agentsPage = joined(
      {
        id: 'agents',
        title: agents.title,
        description: agents.description,
        icon: agents.icon,
        ...(agents.footer ? { footer: agents.footer } : {}),
      },
      [
        ...agentListRows,
        ...under(
          defaultGroup,
          take(agents, ['default-agent', 'light-model', 'tool-loop-abort-cap']),
        ),
        ...startedRows,
        ...(started ? under(started, take(conversation, ['auto-archive-finished-sessions'])) : []),
        ...idleRows,
        ...userCommandsRows,
      ],
      [agents],
    )

    const workflowsPage: SectionDef = {
      id: 'workflows',
      title: t('sections.workflows'),
      description: t('pages.workflows', onHost),
      icon: WorkflowSquare03Icon,
      rows: agents.rows.filter((r) => r.id.startsWith('workflow-')),
    }

    const botsRows = agents.rows.filter((r) => r.id.startsWith('bots-'))
    const botsWorkGroup =
      botsRows.find((r) => r.group?.id === 'work')?.group ?? group('work', t('bots.groups.work'))
    const botsPage: SectionDef = {
      id: 'bots',
      title: t('sections.bots'),
      description: t('pages.bots', onHost),
      icon: BotIcon,
      rows: [
        ...botsRows,
        ...under(botsWorkGroup, take(conversation, ['auto-archive-finished-bot-work'])),
      ],
    }

    const worktrees = group('worktrees', t('git.groups.worktrees'))
    const devtoolsPage = joined(
      {
        id: 'devtools',
        title: t('sections.devtools'),
        description: t('pages.devtools', onHost),
        icon: ComputerTerminal01Icon,
      },
      [
        ...under(
          group('git', t('git.groups.gitAndGithub'), { description: git.description }),
          take(git, ['git', 'gh', 'fetch', 'autofix-max-failures']),
        ),
        ...under(
          worktrees,
          take(git, ['new-session-workspace', 'worktree-root', 'bots-on-current-branch']),
        ),
        ...headed(terminal.rows, 'terminal', terminal.title),
      ],
      [git, terminal],
    )

    const allowedAppsRows = computerUse.rows.filter((row) => row.group?.id === 'allowed-apps')
    const allowedAppsCount = allowedAppsRows.filter((row) => row.id.startsWith('app-')).length
    const allowedAppsPage: SectionDef = {
      id: 'always-allow-apps' as SectionDef['id'],
      title: t('permissions.alwaysAllow.apps.name'),
      description: t('permissions.alwaysAllow.apps.description'),
      icon: Cursor01Icon,
      rows: allowedAppsRows,
    }

    const blockedAppsRows = computerUse.rows.filter((row) => row.group?.id === 'blocked-apps')
    const blockedAppsCount = blockedAppsRows.filter((row) =>
      row.id.startsWith('blocked-app-'),
    ).length
    const blockedAppsPage: SectionDef = {
      id: 'blocked-apps' as SectionDef['id'],
      title: t('computer.groups.blockedApps'),
      description: t('computer.blockedApps.pageDescription'),
      icon: Shield01Icon,
      rows: blockedAppsRows,
    }

    const browserAllowedSiteRows = browser.rows.filter(
      (row) => row.id === 'allowed-sites' || row.id.startsWith('site-'),
    )
    const browserRememberedRows = take(browser, ['remembered-sites'])
    const allowedSitesCount =
      (isWeb ? 0 : browserAllowedSiteRows.filter((row) => row.id.startsWith('site-')).length) +
      rememberedSiteCount +
      imageSiteCount
    const allowedSitesPage: SectionDef = {
      id: 'always-allow-sites' as SectionDef['id'],
      title: t('permissions.alwaysAllow.sites.name'),
      description: t('permissions.alwaysAllow.sites.description'),
      icon: Globe02Icon,
      rows: [
        ...(isWeb ? [] : browserAllowedSiteRows),
        ...(browserRememberedRows.length > 0
          ? browserRememberedRows
          : isWeb
            ? [
                {
                  id: 'remembered-sites',
                  setting: 'browser.remembered-sites',
                  group: group('remembered-sites', t('browser.rememberedSites.name')),
                  layout: 'custom' as const,
                  render: () => <p className="ui-ss-empty">{t('permissions.alwaysAllow.none')}</p>,
                } satisfies RowDef,
              ]
            : []),
        ...take(browser, ['risky-links', 'image-sites']),
      ],
    }

    const allowedDevicesCount = devices.rows.filter((row) => row.id.startsWith('device-')).length
    const allowedDevicesPage: SectionDef = {
      ...devices,
      id: 'always-allow-devices' as SectionDef['id'],
      title: t('permissions.alwaysAllow.devices.name'),
      description: t('permissions.alwaysAllow.devices.description'),
    }

    const artifactConsentRows = without(artifacts, ['document-project-files'])
    const artifactConsentsCount = artifactConsentRows.filter((row) =>
      row.id.startsWith('consent-'),
    ).length
    const artifactConsentsPage: SectionDef = {
      ...artifacts,
      id: 'always-allow-artifacts' as SectionDef['id'],
      title: t('permissions.alwaysAllow.artifacts.name'),
      description: t('permissions.alwaysAllow.artifacts.description'),
      rows: artifactConsentRows,
    }

    const projectConfigCount = projectConfig.rows.filter((row) => !row.searchOnly).length
    const projectConfigPage: SectionDef = {
      ...projectConfig,
      id: 'always-allow-project-config' as SectionDef['id'],
      title: t('permissions.alwaysAllow.projectConfig.name'),
      description: t('permissions.alwaysAllow.projectConfig.description'),
    }

    const alwaysAllowGroup = group('always-allow', t('permissions.groups.alwaysAllow'))
    const alwaysAllowRow = (
      id: string,
      setting: SettingId,
      target: SectionDef,
      count: number,
      localOnly?: boolean,
    ): RowDef => ({
      id,
      setting,
      group: alwaysAllowGroup,
      ...(localOnly ? { here: true } : {}),
      layout: 'custom',
      item: {
        name: target.title,
        description: target.description,
      },
      open: () => openSettingsItem('permissions', target.id),
      render: () => (
        <ItemRow
          item={id}
          label={target.title}
          tile={<Icon icon={target.icon} size={18} />}
          name={target.title}
          right={
            <span className="k-always-allow-count k-num">
              {count > 0 ? count : t('permissions.alwaysAllow.none')}
            </span>
          }
          onOpen={() => openSettingsItem('permissions', target.id)}
        >
          {target.description && <ItemLine wrap>{target.description}</ItemLine>}
        </ItemRow>
      ),
    })

    const computerUseBaseRows = computerUse.rows.filter(
      (row) =>
        row.group?.id !== 'allowed-apps' &&
        row.group?.id !== 'blocked-apps' &&
        !(systemPermissions && (row.id === 'accessibility' || row.id === 'screen-recording')),
    )
    const computerUseGroup = computerUseBaseRows.find(
      (row) => row.group?.id === 'computer-use',
    )?.group
    const blockedAppsNavRow: RowDef[] =
      blockedAppsRows.length > 0 && computerUseGroup
        ? [
            {
              id: 'blocked-apps',
              setting: 'computer-use.blocked-apps',
              group: computerUseGroup,
              layout: 'custom',
              item: {
                name: blockedAppsPage.title,
                description: blockedAppsPage.description,
              },
              open: () => openSettingsItem('permissions', blockedAppsPage.id),
              render: () => (
                <ItemRow
                  item="blocked-apps"
                  label={blockedAppsPage.title}
                  tile={<Icon icon={blockedAppsPage.icon} size={18} />}
                  name={blockedAppsPage.title}
                  right={
                    <span className="k-always-allow-count k-num">
                      {blockedAppsCount > 0 ? blockedAppsCount : t('permissions.alwaysAllow.none')}
                    </span>
                  }
                  onOpen={() => openSettingsItem('permissions', blockedAppsPage.id)}
                >
                  {blockedAppsPage.description && (
                    <ItemLine wrap>{blockedAppsPage.description}</ItemLine>
                  )}
                </ItemRow>
              ),
            },
          ]
        : []
    const computerUseMainRows = [...computerUseBaseRows, ...blockedAppsNavRow]

    const permissionsPage = joined(
      {
        id: 'permissions',
        title: t('sections.permissions'),
        description: t('pages.permissions', onHost),
        icon: SquareLock02Icon,
      },
      [
        ...under(
          group('strict-permissions', t('general.strictPermissions.name'), { unlabeled: true }),
          take(agents, ['strict-permissions']),
        ),
        ...(systemPermissions
          ? part(
              systemPermissions,
              headed(systemPermissions.rows, 'system', systemPermissions.title),
            )
          : []),
        ...part(computerUse, headed(computerUseMainRows, 'computer-use', computerUse.title)),
        ...under(
          group('agents', t('permissions.groups.agents')),
          take(agents, ['agent-passwords']),
        ),
        ...under(group('bot-mcp-tools', t('botMcpTools.group')), [
          {
            id: 'bot-mcp-tools',
            setting: 'bots.mcp-tools',
            layout: 'custom',
            render: () => <BotMcpToolGrants />,
          },
        ]),
        alwaysAllowRow(
          'always-allow-sites',
          'browser.allowed-sites',
          allowedSitesPage,
          allowedSitesCount,
          true,
        ),
        alwaysAllowRow(
          'always-allow-devices',
          'devices.allowed-devices',
          allowedDevicesPage,
          allowedDevicesCount,
          true,
        ),
        alwaysAllowRow(
          'always-allow-apps',
          'computer-use.allowed-apps',
          allowedAppsPage,
          allowedAppsCount,
        ),
        alwaysAllowRow(
          'always-allow-artifacts',
          'artifacts.page-permissions',
          artifactConsentsPage,
          artifactConsentsCount,
        ),
        alwaysAllowRow(
          'always-allow-project-config',
          'project-config.permissions',
          projectConfigPage,
          projectConfigCount,
        ),
        ...here(pageRows('permissions', allowedSitesPage)),
        ...here(pageRows('permissions', allowedDevicesPage)),
        ...pageRows('permissions', allowedAppsPage),
        ...pageRows('permissions', blockedAppsPage),
        ...pageRows('permissions', artifactConsentsPage),
        ...pageRows('permissions', projectConfigPage),
      ],
      [systemPermissions, computerUse, projectConfig, devices, artifacts],
      [
        allowedSitesPage,
        allowedDevicesPage,
        allowedAppsPage,
        blockedAppsPage,
        artifactConsentsPage,
        projectConfigPage,
      ],
    )

    const artifactsPage = joined(
      {
        id: 'artifacts',
        title: artifacts.title,
        description: t('pages.artifactsSection'),
        icon: artifacts.icon,
      },
      [...take(artifacts, ['document-project-files']), ...part(sharing)],
      [artifacts, sharing],
    )

    const sessionsGroup = group('sessions', t('storage.groups.sessions'))
    const importGroup = group('import', t('storage.groups.import'), {
      // The part says so itself while the host cannot migrate from other tools.
      description: migration.rows[0]?.group?.description ?? t('storage.import.description'),
    })
    const usageGroup = group('usage', t('storage.groups.usage'))
    const dangerGroup = group('danger', t('advanced.groups.danger'))
    const storagePage = joined(
      {
        id: 'storage',
        title: t('sections.storage'),
        description: t('pages.storage', onHost),
        icon: HardDriveIcon,
      },
      [
        linkRow('archived-sessions', 'storage.archived', 'storage', archived, sessionsGroup),
        ...pageRows('storage', archived),
        ...under(sessionsGroup, take(advanced, ['scratch-root', 'scratch-session-subdirs'])),
        ...under(importGroup, without(migration, ['migration-cache'])),
        ...under(
          usageGroup,
          take(usage, ['from-computer', 'token-unit', 'turn-display', 'sidebar']),
        ),
        ...usage.rows.filter((r) => r.id.startsWith('logs-')),
        // The space Kettu takes heads itself; the data folder and migrator cache sit under it.
        ...take(advanced, ['storage']),
        ...under(group('space', t('storage.groups.space'), { unlabeled: true }), [
          ...take(advanced, ['data-folder']),
          ...take(migration, ['migration-cache']),
        ]),
        ...under(dangerGroup, [
          ...take(usage, ['clear-record']),
          ...take(advanced, ['remove-sessions']),
        ]),
      ],
      [archived],
      [archived],
    )

    const advancedPage: SectionDef = {
      ...advanced,
      rows: [
        ...take(advanced, ['proxy']),
        ...here(
          take(browser, ['proxy']).map((row) => ({
            ...row,
            id: 'browser-proxy',
            group: advanced.rows.find((r) => r.id === 'proxy')?.group,
          })),
        ),
        ...without(advanced, [
          'proxy',
          'scratch-root',
          'scratch-session-subdirs',
          'data-folder',
          'storage',
          'remove-sessions',
        ]),
      ],
    }

    return [
      [
        generalPage,
        appearancePage,
        layoutPage,
        conversationPage,
        notifications,
        shortcuts,
        browserPage,
        accountPage,
        hosts,
      ],
      [
        agentsPage,
        roles,
        harnesses,
        providers,
        memory,
        workflowsPage,
        botsPage,
        devtoolsPage,
        artifactsPage,
        remotePage,
        sshServers,
        permissionsPage,
        storagePage,
        advancedPage,
      ],
      [updates, about],
    ]
  }, [
    t,
    onHost,
    cloudOff,
    showSync,
    general,
    conversation,
    appearance,
    notifications,
    shortcuts,
    account,
    sync,
    browser,
    hosts,
    devices,
    updates,
    about,
    remote,
    agents,
    roles,
    harnesses,
    providers,
    memory,
    migration,
    usage,
    git,
    terminal,
    sshServers,
    computerUse,
    systemPermissions,
    projectConfig,
    archived,
    artifacts,
    sharing,
    advanced,
    rememberedSiteCount,
    imageSiteCount,
  ])
  return useMemo(() => onTheirSystems(clusters, hostSystem), [clusters, hostSystem])
}
