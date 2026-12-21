import type { ProjectIcon } from '@shared/project-icon'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { cn } from '@renderer/lib/utils'

/**
 * Compact project chip shown before the remote-host pill on rows in Pinned so cross-project
 * pinned sessions and tasks identify their owning project at a glance.
 */
export function ProjectChip({
  name,
  icon,
  away = false,
  className,
}: {
  name: string
  icon?: ProjectIcon | null
  away?: boolean
  className?: string
}) {
  return (
    <span
      data-project-chip=""
      title={name}
      className={cn('kettu-project-chip', away && 'kettu-project-chip--away', className)}
    >
      <span className="kettu-project-chip__icon" aria-hidden="true">
        <ProjectMark icon={icon} size={12} fallback="folder-glyph" />
      </span>
      <span className="kettu-project-chip__name">{name}</span>
    </span>
  )
}
