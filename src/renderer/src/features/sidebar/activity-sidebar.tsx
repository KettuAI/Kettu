import { ActivityBar } from './activity-bar'
import { ActivityPanel } from './activity-panel'

/**
 * Full Activity bar sidebar body rendered under the unchanged toolbar row:
 * 36 px Activity bar | 1 px hairline | Explorer panel (computer switcher, Bots, projects, notices).
 */
export function ActivitySidebarBody() {
  return (
    <div className="kettu-ab-body">
      <ActivityBar />
      <span className="kettu-ab-rule" aria-hidden="true" />
      <ActivityPanel />
    </div>
  )
}
