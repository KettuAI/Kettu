// Settings, Browser as data.

import { useState } from 'react'
import { Globe02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { originLabel } from '@shared/browser'
import { deriveBrowserExtensionUpdateOffer } from '@shared/browser-extension-updates'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { formatShortcut, isWeb } from '@renderer/lib/platform'
import {
  BrowserAutoCloseTabs,
  BrowserDefaultEngine,
  BrowserExternalConnectionRow,
  BrowserIdleDetach,
  BrowserIsolateTabs,
} from './browser-engine-rows'
import { BrowserProxyRow } from './browser-proxy-row'
import { useSettingsStore } from '@renderer/stores/settings'
import { useBrowserExtensionUpdatesStore } from '@renderer/stores/browser-extension-updates'
import { GroupNote } from './rows'
import { BROUGHT_SHOWN, useBroughtSites } from './brought-sites'
import { BringSignInsRow, BroughtMoreRow, BroughtSiteRow } from './sign-ins-rows'
import type { RowDef, SectionDef } from './model'
import {
  AllowedSiteRow,
  AllowedSitesState,
  ClearBrowsingData,
  ImageSitesList,
  RememberedSitesList,
} from './browser-controls'
import { ConfirmLinks, LoadRiskyLinks, OpenLinksIn } from './conversation-controls'
import { useAllowedSites } from './allowed-sites'
import { group } from './section-group'

export function useBrowserSection(): SectionDef {
  const { t } = useTranslation('settings')
  const { sites, error, remove, reload } = useAllowedSites()
  const defaultEngine = useSettingsStore(
    (s) => (s.settings.browser ?? DEFAULT_SETTINGS.browser).defaultEngine,
  )
  const openLinksIn = useSettingsStore((s) => s.settings.thread.openLinksIn)
  const remembered = useSettingsStore((s) => Object.keys(s.settings.thread.alwaysOpenIn).length)
  const allowed = group('allowed-sites', t('browser.groups.allowedSites'), {
    count: sites?.length,
    note: (
      <>
        {error && sites !== null && <GroupNote>{error}</GroupNote>}
        <GroupNote>{t('browser.allowedSites.note')}</GroupNote>
      </>
    ),
  })
  const rememberedGroup = group('remembered-sites', t('browser.rememberedSites.name'), {
    count: remembered > 0 ? remembered : undefined,
  })
  const imageSites = useSettingsStore((s) => s.settings.thread.autoLoadImagesFrom?.length ?? 0)
  const replyContent = group('reply-content', t('browser.imageSites.group'))
  const links = group('links-from-agents', t('browser.groups.links'))
  const engineGroup = group('engine', t('browser.groups.engine'))
  const externalSafetyGroup = group('external-safety', t('browser.groups.externalSafety'))
  const networkGroup = group('network', t('browser.groups.network'))
  const engineRows: RowDef[] = isWeb
    ? []
    : [
        {
          id: 'default-engine',
          setting: 'browser.default-engine',
          description: t(`browser.engine.modeDescriptions.${defaultEngine}`),
          group: engineGroup,
          render: () => <BrowserDefaultEngine label={t('browser.engine.defaultName')} />,
        },
        ...(defaultEngine !== 'builtin'
          ? ([
              {
                id: 'external-connection',
                setting: 'browser.external-connection',
                group: engineGroup,
                layout: 'custom',
                render: () => <BrowserExternalConnectionRow />,
              },
              {
                id: 'isolate-tabs',
                setting: 'browser.isolate-tabs',
                group: externalSafetyGroup,
                render: () => (
                  <BrowserIsolateTabs label={t('browser.externalSafety.isolateTabs.name')} />
                ),
              },
              {
                id: 'auto-close-tabs',
                setting: 'browser.auto-close-tabs',
                group: externalSafetyGroup,
                render: () => (
                  <BrowserAutoCloseTabs label={t('browser.externalSafety.autoCloseTabs.name')} />
                ),
              },
              {
                id: 'idle-detach',
                setting: 'browser.idle-detach',
                group: externalSafetyGroup,
                render: () => (
                  <BrowserIdleDetach label={t('browser.externalSafety.idleDetach.name')} />
                ),
              },
            ] satisfies RowDef[])
          : []),
        {
          id: 'proxy',
          setting: 'browser.proxy',
          description: t('browser.proxy.description'),
          group: networkGroup,
          layout: 'block',
          render: (text) => <BrowserProxyRow label={text} />,
        },
      ]
  const brought = useBroughtSites()
  const [allBrought, setAllBrought] = useState(false)
  const signIns = group('sign-ins', t('browser.groups.signIns'))
  const shownBrought = allBrought ? (brought ?? []) : (brought ?? []).slice(0, BROUGHT_SHOWN)
  // Kettu's browser, which sign-ins are brought into, runs in the desktop app alone.
  const signInRows: RowDef[] = isWeb
    ? []
    : [
        {
          id: 'bring-sign-ins',
          setting: 'browser.bring-sign-ins',
          group: signIns,
          layout: 'custom',
          render: () => <BringSignInsRow />,
        },
        ...shownBrought.map((site): RowDef => ({
          id: `brought-${site.site}`,
          setting: 'browser.brought-sites',
          item: { name: site.site },
          group: signIns,
          layout: 'custom',
          render: () => <BroughtSiteRow site={site} />,
        })),
        ...((brought?.length ?? 0) > BROUGHT_SHOWN
          ? [
              {
                id: 'brought-more',
                setting: 'browser.brought-sites',
                item: { name: t('browser.signIns.showAll', { count: brought!.length }) },
                group: signIns,
                layout: 'custom',
                render: () => (
                  <BroughtMoreRow
                    count={brought!.length}
                    all={allBrought}
                    onToggle={() => setAllBrought((all) => !all)}
                  />
                ),
              } satisfies RowDef,
            ]
          : []),
      ]
  const rows: RowDef[] = [
    ...engineRows,
    ...signInRows,
    {
      id: 'open-links-in',
      setting: 'browser.open-links-in',
      description: t('browser.openLinksIn.description', { mod: formatShortcut('Mod') }),
      group: links,
      render: () => <OpenLinksIn label={t('browser.openLinksIn.name')} />,
    },
    ...(openLinksIn !== 'ask'
      ? [
          {
            id: 'confirm-links',
            setting: 'browser.confirm-links',
            group: links,
            render: () => <ConfirmLinks label={t('browser.confirmLinks.name')} />,
          } satisfies RowDef,
        ]
      : []),
    ...(remembered > 0
      ? [
          {
            id: 'remembered-sites',
            setting: 'browser.remembered-sites',
            group: rememberedGroup,
            layout: 'block',
            render: (text) => <RememberedSitesList label={text} />,
          } satisfies RowDef,
        ]
      : []),
    {
      id: 'risky-links',
      setting: 'browser.risky-links',
      group: replyContent,
      render: () => <LoadRiskyLinks label={t('browser.riskyLinks.name')} />,
    },
    ...(imageSites > 0
      ? [
          {
            id: 'image-sites',
            setting: 'browser.image-sites',
            group: replyContent,
            layout: 'block',
            render: (text) => <ImageSitesList label={text} />,
          } satisfies RowDef,
        ]
      : []),
    {
      id: 'clear-data',
      setting: 'browser.clear-data',
      group: group('site-data', t('browser.groups.siteData')),
      render: () => <ClearBrowsingData />,
    },
    {
      id: 'allowed-sites',
      setting: 'browser.allowed-sites',
      searchOnly: !!sites?.length,
      group: allowed,
      layout: 'custom',
      render: () => (
        <AllowedSitesState
          loading={sites === null && error === null}
          error={sites === null ? error : null}
          onRetry={reload}
        />
      ),
    },
    // The web client has no built-in browser, so no sites it allows.
    ...(isWeb ? [] : (sites ?? [])).map((site): RowDef => ({
      id: `site-${site.origin}`,
      setting: 'browser.allowed-sites',
      item: { name: originLabel(site.origin) },
      group: allowed,
      layout: 'custom',
      render: () => <AllowedSiteRow site={site} onRemove={() => remove(site.origin)} />,
    })),
  ]
  const extUpdateStatus = useBrowserExtensionUpdatesStore((s) => s.status)
  const extOffer = !isWeb ? deriveBrowserExtensionUpdateOffer(extUpdateStatus) : null
  return {
    id: 'browser',
    title: t('sections.browser'),
    // The web client shows only the links rows: the built-in browser runs in the desktop app.
    description: isWeb ? t('pages.browserWeb') : t('pages.browser'),
    icon: Globe02Icon,
    ...(extOffer
      ? {
          mark: t('browser.engine.extensionUpdateNavHint', { version: extOffer.version }),
          markTone: 'info' as const,
        }
      : {}),
    rows,
  }
}
