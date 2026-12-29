// Lazy blank-tab pane for the side panel: shows the eight cards by default, or the themed
// row launcher when a theme draws `panel.launcher`.

import { SidebarRightIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { PaneBody, PaneEmpty, PaneIcon } from './panel-button'
import { SurfaceCards } from './surface-cards'

const SurfaceList = lazyPart(() =>
  import('./surface-list').then((module) => ({ default: module.SurfaceList })),
)

/** The side panel's blank tab shown when opening an empty panel or pressing `+`. */
export function SurfacesPane({
  panel,
  projectPath,
}: {
  panel: string
  projectPath: string | null
}) {
  const { t } = useTranslation(['shell'])
  // A theme that draws the list's rows keeps the list: its template is made for a row.
  const themed = useThemeComponent('panel.launcher')
  if (!themed) {
    return (
      <PaneBody>
        <SurfaceCards panel={panel} projectPath={projectPath} />
      </PaneBody>
    )
  }
  return (
    <PaneBody>
      <div className="kp-body">
        <PaneEmpty
          icon={<PaneIcon icon={SidebarRightIcon} size={20} />}
          title={t('shell:surfaces.empty.title')}
          text={t('shell:surfaces.empty.text')}
        >
          <div className="mt-4">
            <PartBoundary>
              <SurfaceList panel={panel} projectPath={projectPath} />
            </PartBoundary>
          </div>
        </PaneEmpty>
      </div>
    </PaneBody>
  )
}
