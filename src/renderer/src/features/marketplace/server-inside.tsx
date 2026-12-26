// What is behind an installed server's page: its calls, its logs and its settings, each over the
// whole width, with the way back to the page.

import { useTranslation } from 'react-i18next'
import type { MarketServer } from '@shared/marketplace'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { ItemFrame } from './item-frame'
import { PageHeading } from './market-ui'
import { ServerCalls } from './server-calls'
import { ServerLogs, ServerProcesses } from './server-logs'
import { ServerSettings } from './server-settings'
import { type InsideView, serverViews } from './server-views'

export function ServerInside({
  server,
  name,
  view,
  onView,
  onBack,
}: {
  server: MarketServer
  name: string
  view: InsideView
  onView: (view: InsideView) => void
  onBack: () => void
}) {
  const { t } = useTranslation('marketplace')
  return (
    <ItemFrame back={{ label: name, onBack }}>
      <PageHeading
        title={t(`mcp.tabs.${view}`)}
        end={
          <SegmentedControl
            variant="tray"
            kind="tabs"
            aria-label={name}
            value={view}
            onChange={onView}
            options={serverViews(server).map((value) => ({
              value,
              label: t(`mcp.tabs.${value}`),
            }))}
          />
        }
      />
      {view === 'calls' ? (
        <ServerCalls server={server} />
      ) : view === 'logs' ? (
        <div className="mkt-list">
          <ServerProcesses server={server} />
          <ServerLogs server={server} />
        </div>
      ) : (
        <ServerSettings server={server} />
      )}
    </ItemFrame>
  )
}
