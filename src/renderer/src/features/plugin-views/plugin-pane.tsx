// A plugin's pane as a tab of the side panel: one of its views, on the host the session runs on.
// A plugin that is off, gone or crashed shows that view's own error state, never a broken panel,
// and one whose required settings are empty shows how to set it up.

import { useMemo, type ReactNode } from 'react'
import { Settings02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PluginViewPlace } from '@shared/plugin-views'
import { Button } from '@renderer/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@renderer/components/ui/empty'
import { missingWords } from '@renderer/features/marketplace/plugin-model'
import { openPluginPage } from '@renderer/features/marketplace/plugin-landing'
import { Glyph } from '@renderer/features/shell/glyph'
import { PaneBody } from '@renderer/features/shell/panel-button'
import { hostAt, type HostRequest } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { usePluginSurfaces, type PluginSurface } from '@renderer/stores/plugin-surfaces'
import {
  isNewSessionPanel,
  newSessionPanelHost,
  panelSession,
  shownDoc,
  useViewStore,
  type SessionView,
} from '@renderer/stores/view'
import { languageText, surfaceTitle } from './plugin-text'
import { PluginTile } from './plugin-tile'
import { PluginView } from './plugin-view'

export default function PluginPane({
  panel,
  projectPath,
}: {
  panel: string
  projectPath: string | null
}) {
  const tab = useViewStore((s) => shownDoc(s, panel))
  const hostId =
    projectPath !== null
      ? hostOfPath(projectPath)
      : isNewSessionPanel(panel)
        ? newSessionPanelHost(panel)
        : null
  const request = useMemo<HostRequest>(
    () => (method, params) => hostAt(hostId, method, params),
    [hostId],
  )
  const surfaces = usePluginSurfaces(hostId)
  if (tab?.kind !== 'plugin') return null
  const surface = surfaces.plugins.find((plugin) => plugin.pluginId === tab.pluginId)
  // The plugin's page, whose Back returns to this session once it has one.
  const sessionId = panelSession(panel)
  const from: SessionView | undefined =
    sessionId && projectPath !== null ? { kind: 'session', sessionId, projectPath } : undefined
  const place: PluginViewPlace = {
    ...(sessionId ? { sessionId } : {}),
    ...(!sessionId && projectPath !== null ? { projectPath } : {}),
  }
  const settings = <PluginSettingsButton pluginId={tab.pluginId} hostId={hostId} from={from} />
  if (surface && surface.missing.length > 0) {
    return (
      <PaneBody>
        <PluginSetUp
          surface={surface}
          viewId={tab.viewId}
          hostId={hostId}
          from={from}
          tools={settings}
        />
      </PaneBody>
    )
  }
  return (
    <PaneBody>
      <PluginView
        // Starts over when the plugin is turned off or on; refreshes in place on updates.
        key={surface ? 'on' : 'off'}
        request={request}
        hostId={hostId}
        pluginId={tab.pluginId}
        viewId={tab.viewId}
        params={tab.params}
        place={place}
        revision={surface?.revision}
        tools={settings}
      />
    </PaneBody>
  )
}

/** The bar's last tool: the plugin's page. */
function PluginSettingsButton({
  pluginId,
  hostId,
  from,
}: {
  pluginId: string
  hostId: string | null
  from?: SessionView
}) {
  const { t } = useTranslation('plugin-views')
  return (
    <Button
      variant="quiet"
      size="icon-sm"
      aria-label={t('pluginSettings')}
      title={t('pluginSettings')}
      onClick={() => openPluginPage(pluginId, { from, hostId })}
    >
      <Glyph icon={Settings02Icon} size={15} />
    </Button>
  )
}

/**
 * A view while a required setting is empty: what it would show, and the way to set it up. With
 * `tools`, under a pane's bar.
 */
export function PluginSetUp({
  surface,
  viewId,
  hostId,
  from,
  tools,
}: {
  surface: PluginSurface
  viewId: string
  hostId: string | null
  from?: SessionView
  tools?: ReactNode
}) {
  const { t, i18n } = useTranslation('plugin-views')
  const plugin = surfaceTitle(surface, i18n.language)
  const shown = surface.views.find((item) => item.id === viewId)
  const view = (shown && languageText(shown.title, i18n.language)) || viewId
  return (
    <div className="kpv">
      {tools && (
        <div className="kpv-bar">
          <PluginTile name={surface.name} icon={surface.icon} size={14} />
          <div className="kpv-scope">
            <span>{plugin}</span>
          </div>
          {tools}
        </div>
      )}
      <div className="kpv-scroll">
        <Empty className="kpv-state">
          <EmptyHeader>
            <EmptyMedia>
              <PluginTile name={surface.name} icon={surface.icon} size={56} />
            </EmptyMedia>
            <EmptyTitle>{t('setup.title', { plugin, view })}</EmptyTitle>
            <EmptyDescription>
              {t('setup.text', { plugin, missing: missingWords(surface.missing) })}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button
              size="sm"
              onClick={() => openPluginPage(surface.pluginId, { setup: true, from, hostId })}
            >
              {t('setup.action', { plugin })}
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    </div>
  )
}
