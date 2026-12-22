// Settings, Artifacts as data.

import { useEffect, useState } from 'react'
import { StackStarIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ArtifactConsentRow } from '@shared/artifact-capabilities'
import { basename } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { findProjectForPath, useProjectsStore } from '@renderer/stores/projects'
import { useHostScope } from '@renderer/stores/host-scope'
import { useViewStore } from '@renderer/stores/view'
import { ConsentRow, ConsentsState } from './artifacts-section'
import type { RowDef, SectionDef } from './model'
import { GeneralSwitch } from './general-controls'
import { group } from './section-group'

/** What the user allowed the artifacts' pages on the host, read again whenever it changes. */
function useConsents() {
  const { request } = useHostScope()
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'permissions')
  const [rows, setRows] = useState<ArtifactConsentRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!active) return
    let live = true
    const load = (): void => {
      request('artifacts.consents', undefined).then(
        (list) => {
          if (!live) return
          setRows(list)
          setError(null)
        },
        (reason: unknown) => {
          if (live) setError(errorMessage(reason))
        },
      )
    }
    load()
    const off = window.kettu.agents.onEvent((event) => {
      if (event.type === 'artifacts.consentsChanged') load()
    })
    return () => {
      live = false
      off()
    }
  }, [active, request, attempt])
  return { rows, error, retry: () => setAttempt((n) => n + 1) }
}

/** Settings › Artifacts: the pages the user allowed to read project files or ask the agent. */
export function useArtifactsSection(): SectionDef {
  const { t } = useTranslation('settings')
  const { rows, error, retry } = useConsents()
  const projects = useProjectsStore((s) => s.projects)
  const where = (row: ArtifactConsentRow): string =>
    findProjectForPath(projects, row.project)?.name ?? basename(row.project)
  const documents = group('documents', t('artifacts.documents.group'))
  const list = group('page-permissions', t('artifacts.group'))
  return {
    id: 'artifacts',
    title: t('sections.artifacts'),
    description: t('pages.artifacts'),
    icon: StackStarIcon,
    rows: [
      {
        id: 'document-project-files',
        setting: 'artifacts.document-project-files',
        group: documents,
        render: () => (
          <GeneralSwitch
            field="documentProjectFiles"
            label={t('artifacts.documents.projectFiles.name')}
          />
        ),
      },
      ...(rows ?? []).map((row): RowDef => ({
        id: `consent-${row.artifactId}`,
        setting: 'artifacts.page-permissions',
        item: { name: row.title, description: where(row) },
        group: list,
        layout: 'custom',
        render: () => <ConsentRow row={row} where={where(row)} />,
      })),
    ],
    footer:
      rows === null ? (
        <ConsentsState state={error ? 'failed' : 'loading'} error={error} onRetry={retry} />
      ) : (
        rows.length === 0 && <ConsentsState state="empty" />
      ),
  }
}
