// Which projects an MCP server or a skill goes to: all of them, only the ones picked, or all but
// those.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Folder01Icon } from '@hugeicons/core-free-icons'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { McpProjects } from '@shared/mcp-insight'
import { withProjects } from '@shared/project-scope'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { useHostScope } from '@renderer/stores/host-scope'
import { useProjectsStore } from '@renderer/stores/projects'
import { changeServer, setSkillProjects } from './actions'
import {
  GlyphTile,
  MarketDialog,
  MarketDialogBody,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton, Tray, TrayChoice } from './market-ui'
import { homeShort } from './model'

type ProjectsMode = 'all' | McpProjects['mode']

export type ProjectsOf = { kind: 'skill'; item: MarketSkill } | { kind: 'mcp'; item: MarketServer }

/** Picks the projects whose sessions have it; every choice counts at once. */
export function ProjectsDialog({
  name,
  open,
  onOpenChange,
  ...of
}: ProjectsOf & { name: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const all = useProjectsStore((s) => s.projects)
  const projects = useMemo(
    () => all.filter((project) => hostOfPath(project.path) === scope.hostId),
    [all, scope.hostId],
  )
  const value = of.item.projects
  const mode: ProjectsMode = value?.mode ?? 'all'
  const paths = value?.paths ?? []
  const save = (next: McpProjects | null) => {
    if (of.kind === 'skill') void setSkillProjects(scope, of.item.id, next)
    else void changeServer(scope, of.item.id, (server) => withProjects(server, next))
  }
  return (
    <MarketDialog open={open} onOpenChange={onOpenChange} width="small">
      <MarketDialogHead
        tile={<GlyphTile icon={Folder01Icon} />}
        title={t('market.item.projectsTitle', { name })}
        line={t('market.item.projectsLine')}
      />
      <MarketDialogBody>
        <SegmentedControl<ProjectsMode>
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
        {mode !== 'all' &&
          (projects.length === 0 ? (
            <p>{t('mcp.page.noProjects')}</p>
          ) : (
            <Tray className="mkt-lines--scroll">
              {projects.map((project) => {
                const path = hostPath(project.path)
                const on = paths.includes(path)
                return (
                  <TrayChoice
                    key={project.path}
                    many
                    on={on}
                    title={project.name}
                    line={homeShort(path)}
                    onSelect={() =>
                      save({
                        mode,
                        paths: on ? paths.filter((item) => item !== path) : [...paths, path],
                      })
                    }
                  />
                )
              })}
            </Tray>
          ))}
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton look="main" onClick={() => onOpenChange(false)}>
          {t('market.do.done')}
        </MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}
