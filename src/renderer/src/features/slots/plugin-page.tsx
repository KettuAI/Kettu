// A plugin's page in the main area: one of its views on its own, with the computer it is read from
// when several have the plugin. A plugin that is off, gone or not set up says so here, and nothing
// it does reaches past the page.

import { useMemo } from 'react'
import { ArrowDown01Icon, PuzzleIcon, Settings02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PluginViewParams } from '@shared/plugin-views'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@renderer/components/ui/empty'
import { openPluginPage } from '@renderer/features/marketplace/plugin-landing'
import { PluginSetUp } from '@renderer/features/plugin-views/plugin-pane'
import { PluginView } from '@renderer/features/plugin-views/plugin-view'
import { Glyph } from '@renderer/features/shell/glyph'
import { PAGE_TITLE, PageHead } from '@renderer/features/shell/top-bar'
import { WindowHostAway } from '@renderer/features/shell/window-host-away'
import { hostAt, type HostRequest } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { openPluginMain } from '@renderer/stores/plugin-page'
import { usePluginSurfaces, usePluginSurfacesStore } from '@renderer/stores/plugin-surfaces'
import { useHostAway, useHostName } from '@renderer/stores/window-host'
import { pluginPlace } from './place'
import { useSidebarPages } from './sidebar-slot'
import { useSlotHosts } from './use-slot-hosts'
import './slots.css'

export default function PluginPage({
  hostId,
  pluginId,
  viewId,
  params,
}: {
  hostId: string | null
  pluginId: string
  viewId: string
  params?: PluginViewParams
}) {
  const { t, i18n } = useTranslation('plugin-views')
  const { loaded } = usePluginSurfaces(hostId)
  const byHost = usePluginSurfacesStore((s) => s.byHost)
  const shown = useSlotHosts()
  const sidebarPages = useSidebarPages()
  const { surface, title, icon } = pluginPlace(
    { byHost },
    { hostId, pluginId, viewId },
    i18n.language,
  )
  const away = useHostAway(hostId)
  const request = useMemo<HostRequest>(
    () => (method, given) => hostAt(hostId, method, given),
    [hostId],
  )
  const matchedSidebarPage = sidebarPages.find((page) =>
    page.shows({ kind: 'plugin-page', hostId, pluginId, viewId }),
  )
  const singleHost = useMemo(() => {
    let count = 0
    for (const id of shown) {
      if (
        byHost[id ?? '']?.plugins.some(
          (plugin) =>
            plugin.pluginId === pluginId && plugin.views.some((view) => view.id === viewId),
        )
      ) {
        count += 1
      }
    }
    return count < 2
  }, [byHost, pluginId, shown, viewId])
  const name =
    (singleHost ? matchedSidebarPage?.title : undefined) ?? title ?? t('slots.page.title')
  const tools = (
    <>
      <HostMenu hostId={hostId} pluginId={pluginId} viewId={viewId} />
      <Button
        variant="quiet"
        size="icon-sm"
        aria-label={t('pluginSettings')}
        title={t('pluginSettings')}
        onClick={() => openPluginPage(pluginId, { hostId })}
      >
        <Glyph icon={Settings02Icon} size={15} />
      </Button>
    </>
  )
  return (
    <div data-kettu-region="plugin-page" className="flex h-full min-h-0 flex-col">
      <PageHead icon={icon} title={name} />
      {/* On a phone the window's corner buttons lie over the top of the page. */}
      <h1 className={cn(PAGE_TITLE, 'px-4 pt-13')}>{name}</h1>
      {away ? (
        <WindowHostAway hostId={hostId} read={false} className="m-4" />
      ) : loaded && !surface ? (
        <Gone hostId={hostId} pluginId={pluginId} />
      ) : surface && surface.missing.length > 0 ? (
        <PluginSetUp surface={surface} viewId={viewId} hostId={hostId} tools={tools} />
      ) : (
        <PluginView
          hostId={hostId}
          request={request}
          pluginId={pluginId}
          viewId={viewId}
          {...(params ? { params } : {})}
          revision={surface?.revision}
          tools={tools}
          className="kpv-page"
        />
      )}
    </div>
  )
}

/** The computer the page is read from, once a second one shown in the window has the plugin. */
function HostMenu({
  hostId,
  pluginId,
  viewId,
}: {
  hostId: string | null
  pluginId: string
  viewId: string
}) {
  const { t } = useTranslation('plugin-views')
  const nameOf = useHostName()
  const shown = useSlotHosts()
  const byHost = usePluginSurfacesStore((s) => s.byHost)
  const hosts = shown.filter((id) =>
    byHost[id ?? '']?.plugins.some(
      (plugin) => plugin.pluginId === pluginId && plugin.views.some((view) => view.id === viewId),
    ),
  )
  if (hosts.length < 2) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="quiet" size="xs" aria-label={t('slots.page.computer')} />}
      >
        <span className="max-w-40 truncate">{nameOf(hostId)}</span>
        <Glyph icon={ArrowDown01Icon} size={12} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup
          value={hostId ?? ''}
          onValueChange={(next) => openPluginMain({ hostId: next || null, pluginId, viewId })}
        >
          {hosts.map((id) => (
            <DropdownMenuRadioItem key={id ?? ''} value={id ?? ''} closeOnClick>
              {nameOf(id)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The page of a plugin that was turned off or removed, or whose update dropped the view. */
function Gone({ hostId, pluginId }: { hostId: string | null; pluginId: string }) {
  const { t } = useTranslation('plugin-views')
  const installed = usePluginSurfacesStore(
    (s) => s.byHost[hostId ?? '']?.installed.includes(pluginId) ?? false,
  )
  return (
    <Empty className="kpv-state">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Glyph icon={PuzzleIcon} size={20} />
        </EmptyMedia>
        <EmptyTitle>{t('slots.page.gone')}</EmptyTitle>
        <EmptyDescription>{t('slots.page.goneText')}</EmptyDescription>
      </EmptyHeader>
      {installed && (
        <EmptyContent>
          <Button variant="outline" size="sm" onClick={() => openPluginPage(pluginId, { hostId })}>
            {t('slots.openPlugin')}
          </Button>
        </EmptyContent>
      )}
    </Empty>
  )
}
