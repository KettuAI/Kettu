// Which projects an MCP server or a skill goes to: all of them, only the ones picked, or all but
// those.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { McpProjects } from '@shared/mcp-insight'
import { withProjects } from '@shared/project-scope'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { useHostScope } from '@renderer/stores/host-scope'
import { useProjectsStore } from '@renderer/stores/projects'
import { changeServer, setSkillProjects } from './actions'
import { homeShort } from './model'

type ProjectsMode = 'all' | McpProjects['mode']

function ProjectsChoice({
  value,
  save,
}: {
  value: McpProjects | undefined
  save: (next: McpProjects | null) => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const all = useProjectsStore((s) => s.projects)
  const projects = useMemo(
    () => all.filter((project) => hostOfPath(project.path) === scope.hostId),
    [all, scope.hostId],
  )
  const mode: ProjectsMode = value?.mode ?? 'all'
  const paths = value?.paths ?? []
  return (
    <div className="k-mcp-projects">
      <SegmentedControl<ProjectsMode>
        size="sm"
        variant="tray"
        aria-label={t('mcp.page.projects')}
        value={mode}
        onChange={(next) => save(next === 'all' ? null : { mode: next, paths })}
        options={[
          { value: 'all', label: t('mcp.page.projectsAll') },
          { value: 'only', label: t('mcp.page.projectsOnly') },
          { value: 'except', label: t('mcp.page.projectsExcept') },
        ]}
      />
      {mode !== 'all' && (
        <ul className="k-mcp-project-list">
          {projects.length === 0 && <li className="k-mcp-muted">{t('mcp.page.noProjects')}</li>}
          {projects.map((project) => {
            const path = hostPath(project.path)
            return (
              <li key={project.path}>
                <label>
                  <Checkbox
                    checked={paths.includes(path)}
                    onCheckedChange={(checked) =>
                      save({
                        mode,
                        paths:
                          checked === true
                            ? [...paths, path]
                            : paths.filter((item) => item !== path),
                      })
                    }
                  />
                  <span>{project.name}</span>
                  <code className="k-mkt-mono">{homeShort(path)}</code>
                </label>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

export function McpProjectsChoice({ server }: { server: MarketServer }) {
  const scope = useHostScope()
  return (
    <ProjectsChoice
      value={server.projects}
      save={(next) => void changeServer(scope, server.id, (current) => withProjects(current, next))}
    />
  )
}

export function SkillProjectsChoice({ skill }: { skill: MarketSkill }) {
  const scope = useHostScope()
  return (
    <ProjectsChoice
      value={skill.projects}
      save={(next) => void setSkillProjects(scope, skill.id, next)}
    />
  )
}
