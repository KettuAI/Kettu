// Settings › Project config: inspect, switch skipped folders to allowed, or reset per-folder
// project configuration authorizations (project settings/skills, hooks, and project MCP servers).

import { useEffect, useState } from 'react'
import { Shield01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ProjectConfigConsentRow } from '@shared/agent-host'
import { errorMessage } from '@renderer/lib/host'
import { useHostContext } from '@renderer/lib/host-features'
import { useHostScope } from '@renderer/stores/host-scope'
import { subscribeProjectConfigConsentsChanged } from '@renderer/stores/project-config-events'
import { useViewStore } from '@renderer/stores/view'
import type { GroupDef, RowDef, SectionDef } from './model'
import { ProjectConfigRow, ProjectConfigState } from './project-config-rows'

/** Reads the scoped host's project config authorization records and refreshes on changes. */
function useProjectConfigConsents() {
  const { hostId, request } = useHostScope()
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'project-config')
  const [state, setState] = useState<{
    hostId: string | null
    rows: ProjectConfigConsentRow[] | null
    error: string | null
  }>({ hostId, rows: null, error: null })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!active) return
    let live = true
    const load = (): void => {
      request('projectConfig.consents', undefined).then(
        (list) => {
          if (!live) return
          setState({ hostId, rows: list, error: null })
        },
        (reason: unknown) => {
          if (live) setState({ hostId, rows: null, error: errorMessage(reason) })
        },
      )
    }
    load()
    const off = subscribeProjectConfigConsentsChanged(hostId, load)
    return () => {
      live = false
      off()
    }
  }, [active, hostId, request, attempt])

  const matched = state.hostId === hostId
  return {
    rows: matched ? state.rows : null,
    error: matched ? state.error : null,
    retry: () => setAttempt((n) => n + 1),
  }
}

/** Settings › Project config section definition for the active host scope. */
export function useProjectConfigSection(): SectionDef {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const { rows, error, retry } = useProjectConfigConsents()
  const list: GroupDef = {
    id: 'project-config-permissions',
    label: t('projectConfig.group'),
    ...(rows && rows.length > 0 ? { count: rows.length } : {}),
  }

  const itemRows: RowDef[] = (rows ?? []).map((row) => ({
    id: `project-config-${row.folder}`,
    setting: 'project-config.permissions',
    item: {
      name: row.name,
      description: row.path,
      keywords: [row.path, row.status, ...row.harnesses].join(' '),
    },
    group: list,
    layout: 'custom',
    render: () => <ProjectConfigRow row={row} />,
  }))

  return {
    id: 'project-config',
    title: t('sections.project-config'),
    description: t('pages.project-config', onHost),
    icon: Shield01Icon,
    rows:
      itemRows.length > 0
        ? itemRows
        : [
            {
              // Keeps the section discoverable in Settings search before rows load or when empty.
              id: 'project-config-permissions',
              setting: 'project-config.permissions',
              group: list,
              searchOnly: true,
              layout: 'custom',
              render: () => null,
            },
          ],
    footer:
      rows === null ? (
        <ProjectConfigState state={error ? 'failed' : 'loading'} error={error} onRetry={retry} />
      ) : (
        rows.length === 0 && <ProjectConfigState state="empty" />
      ),
  }
}
