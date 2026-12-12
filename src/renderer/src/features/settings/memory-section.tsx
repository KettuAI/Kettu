import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { MemoryEntry, MemoryProject, MemoryScope } from '@shared/memory'
import { MEMORY_GLYPH } from '@renderer/features/session/entries/tool-call-model'
import { useHostContext } from '@renderer/lib/host-features'
import { useHostScope } from '@renderer/stores/host-scope'
import { ALL_MEMORY_PROJECTS, chooseMemoryProject, useMemoryProject } from '@renderer/stores/memory'
import { openSettingsItem, useViewStore } from '@renderer/stores/view'
import {
  useAllProjectMemories,
  useMemoryEntries,
  useMemoryOverview,
  type ProjectMemoryItem,
} from './memory-data'
import { memoryItemKey } from './memory-items'
import { MemoryEntryPage, ReadFailed } from './memory-page'
import {
  AddButton,
  AddProjectButton,
  EmptyAllProjects,
  EmptyLayer,
  EntryRow,
  ImportNotice,
  ListFailed,
  MemoryPending,
  MemorySwitch,
  MemorySearch,
  NoMatches,
  NoProjects,
  PendingRow,
  ProjectPicker,
  ShowMoreRow,
} from './memory-rows'
import type { GroupDef, RowDef, SectionDef } from './model'

const GLOBAL: MemoryScope = { layer: 'global' }
/** A layer longer than this lists its latest `SHORT` entries and a row that shows the rest. */
const LONG = 12
const SHORT = 10

function group(id: string, label: string, extra?: Omit<GroupDef, 'id' | 'label'>): GroupDef {
  return { id, label, ...extra }
}

/**
 * Settings > Memory: the switch, then global memory and either all non-empty projects or one
 * project's entries, each opening a page of its own; an offer to import what agents remember on
 * their own while there is any.
 */
export function useMemorySection(): SectionDef {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const { hostId } = useHostScope()
  // Fetch memory.overview / memory.list only while Settings > Memory is open to avoid scanning
  // project memory directories when viewing unrelated settings sections.
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'memory')
  const overview = useMemoryOverview(active)
  const projects = useMemo(() => overview.value?.projects ?? [], [overview.value?.projects])
  const nonEmptyProjects = useMemo(() => projects.filter((p) => p.count > 0), [projects])
  const totalProjectCount = useMemo(() => projects.reduce((sum, p) => sum + p.count, 0), [projects])
  const chosen = useMemoryProject(hostId)
  const hasChosenProject = chosen !== null && projects.some((p) => p.path === chosen)
  const allSelected =
    totalProjectCount > 0 &&
    (chosen === ALL_MEMORY_PROJECTS || (!hasChosenProject && nonEmptyProjects.length > 1))
  const project = allSelected
    ? null
    : (projects.find((p) => p.path === chosen) ?? nonEmptyProjects[0] ?? projects[0] ?? null)
  const path = project?.path ?? null
  const projectScope = useMemo<MemoryScope | null>(
    () => (active && !allSelected && path !== null ? { layer: 'project', project: path } : null),
    [active, allSelected, path],
  )
  const list = useMemoryEntries(projectScope)
  const allList = useAllProjectMemories(active && allSelected ? nonEmptyProjects : null)
  const [query, setQuery] = useState('')
  // Kept per selected view key, so switching projects starts folded again.
  const [allOf, setAllOf] = useState<string | null>(null)
  const needle = query.trim().toLowerCase()
  const matches = (entry: MemoryEntry): boolean =>
    needle === '' ||
    `${entry.title}\n${entry.description}\n${entry.body}`.toLowerCase().includes(needle)
  const matchesProjectItem = (item: ProjectMemoryItem): boolean =>
    needle === '' ||
    (allSelected
      ? `${item.entry.title}\n${item.entry.description}\n${item.entry.body}\n${item.project.name}`
      : `${item.entry.title}\n${item.entry.description}\n${item.entry.body}`
    )
      .toLowerCase()
      .includes(needle)

  const base = {
    id: 'memory' as const,
    title: t('sections.memory'),
    description: t('pages.memory', onHost),
    icon: MEMORY_GLYPH,
    itemPage: (item: string) => <MemoryEntryPage item={item} />,
  }
  const switchRow = { id: 'enabled', setting: 'memory.enabled' as const }
  const read = overview.value
  if (read === null) {
    return {
      ...base,
      rows: [{ ...switchRow, searchOnly: true, render: () => null }],
      footer:
        overview.error === null ? (
          <MemoryPending />
        ) : (
          <ReadFailed error={overview.error} onRetry={overview.retry} />
        ),
    }
  }

  const preserveAllProjects = () => {
    if (allSelected && chosen !== ALL_MEMORY_PROJECTS) {
      chooseMemoryProject(hostId, ALL_MEMORY_PROJECTS)
    }
  }

  const entryRow = (
    scope: MemoryScope,
    entry: MemoryEntry,
    within: GroupDef,
    ownerProject?: MemoryProject,
  ): RowDef => {
    const item = memoryItemKey(scope, entry.id)
    const open = () => {
      preserveAllProjects()
      openSettingsItem('memory', item)
    }
    return {
      id: `entry:${item}`,
      setting: 'memory.entries',
      item: { name: entry.title, description: entry.description },
      group: within,
      layout: 'custom',
      render: () => (
        <EntryRow
          item={item}
          entry={entry}
          project={ownerProject}
          onOpen={open}
          onSelectProject={
            ownerProject ? (projectPath) => chooseMemoryProject(hostId, projectPath) : undefined
          }
        />
      ),
      open,
    }
  }
  // Entries the page leaves out, cut short or filtered away, stay findable in Settings' search.
  const hiddenRow = (scope: MemoryScope, entry: MemoryEntry, within: GroupDef): RowDef => ({
    ...entryRow(scope, entry, within),
    searchOnly: true,
    render: () => null,
  })

  const rows: RowDef[] = [
    {
      ...switchRow,
      description: t(read.enabled ? 'memory.switch.on' : 'memory.switch.off'),
      group: group('state', t('memory.switch.name'), {
        unlabeled: true,
        note: read.importable > 0 ? <ImportNotice importable={read.importable} /> : undefined,
      }),
      render: () => <MemorySwitch enabled={read.enabled} />,
    },
  ]

  const searchGroup = group('search', t('memory.search.placeholder'), {
    unlabeled: true,
    plain: true,
  })
  rows.push({
    id: 'search',
    setting: 'memory.entries',
    item: { name: t('memory.search.placeholder') },
    group: searchGroup,
    layout: 'custom',
    render: () => <MemorySearch value={query} onChange={setQuery} />,
  })
  const globalGroup = group('global', t('memory.global.group'), {
    count: read.global.length > 0 ? read.global.length : undefined,
    actions: read.global.length > 0 && <AddButton scope={GLOBAL} />,
  })
  rows.push(
    ...read.global.map((entry) =>
      matches(entry) ? entryRow(GLOBAL, entry, globalGroup) : hiddenRow(GLOBAL, entry, globalGroup),
    ),
  )
  if (read.global.length === 0 && needle === '')
    rows.push({
      id: 'global-add',
      setting: 'memory.entries',
      item: { name: t('memory.add') },
      group: globalGroup,
      layout: 'custom',
      render: () => <EmptyLayer scope={GLOBAL} projectName="" />,
    })

  const selectedKey = allSelected ? ALL_MEMORY_PROJECTS : (project?.path ?? null)
  const items: ProjectMemoryItem[] | null = allSelected
    ? allList.value
    : project && list.value !== null
      ? list.value.map((entry) => ({ project, entry }))
      : null
  const listError = allSelected ? allList.error : list.error
  const retryList = allSelected ? allList.retry : list.retry
  const projectCount =
    items !== null
      ? items.length > 0
        ? items.length
        : undefined
      : allSelected && totalProjectCount > 0
        ? totalProjectCount
        : undefined

  const projectGroup = group('project', t('memory.project.group'), {
    count: projectCount,
    actions: selectedKey !== null && (
      <>
        <ProjectPicker projects={projects} value={selectedKey} />
        {items &&
          items.length > 0 &&
          (allSelected ? (
            <AddProjectButton projects={projects} onBeforeAdd={preserveAllProjects} />
          ) : (
            projectScope && <AddButton scope={projectScope} />
          ))}
      </>
    ),
  })
  if (selectedKey === null) {
    rows.push({
      id: 'no-projects',
      setting: 'memory.entries',
      item: { name: t('memory.empty.noProjectsTitle') },
      group: projectGroup,
      layout: 'custom',
      render: () => <NoProjects />,
    })
    return { ...base, rows }
  }
  if (items === null) {
    rows.push({
      id: 'project-state',
      setting: 'memory.entries',
      item: { name: allSelected ? t('memory.project.all') : (project?.name ?? '') },
      group: projectGroup,
      layout: 'custom',
      render: () =>
        listError === null ? <PendingRow /> : <ListFailed error={listError} onRetry={retryList} />,
    })
    return { ...base, rows }
  }
  if (items.length === 0) {
    if (allSelected && needle !== '') {
      rows.push({
        id: 'no-matches',
        setting: 'memory.entries',
        item: { name: t('memory.search.none', { query: query.trim() }) },
        group: projectGroup,
        layout: 'custom',
        render: () => <NoMatches query={query.trim()} />,
      })
      return { ...base, rows }
    }
    rows.push({
      id: 'project-add',
      setting: 'memory.entries',
      item: { name: t('memory.add') },
      group: projectGroup,
      layout: 'custom',
      render: () =>
        allSelected || !project || !projectScope ? (
          <EmptyAllProjects projects={projects} onBeforeAdd={preserveAllProjects} />
        ) : (
          <EmptyLayer scope={projectScope} projectName={project.name} />
        ),
    })
    return { ...base, rows }
  }
  const found = items.filter(matchesProjectItem)
  // The project's group stays while searching, so its picker can switch to another project.
  const hidden = (some: readonly ProjectMemoryItem[]): RowDef[] =>
    some.map((item) =>
      hiddenRow({ layer: 'project', project: item.project.path }, item.entry, projectGroup),
    )
  if (found.length === 0 && needle !== '') {
    rows.push(...hidden(items))
    rows.push({
      id: 'no-matches',
      setting: 'memory.entries',
      item: { name: t('memory.search.none', { query: query.trim() }) },
      group: projectGroup,
      layout: 'custom',
      render: () => <NoMatches query={query.trim()} />,
    })
    return { ...base, rows }
  }
  const short = needle === '' && allOf !== selectedKey && found.length > LONG
  const shown = short ? found.slice(0, SHORT) : found
  const shownSet = new Set(shown)
  rows.push(
    ...shown.map((item) =>
      entryRow(
        { layer: 'project', project: item.project.path },
        item.entry,
        projectGroup,
        allSelected ? item.project : undefined,
      ),
    ),
  )
  rows.push(...hidden(items.filter((item) => !shownSet.has(item))))
  if (short)
    rows.push({
      id: 'project-more',
      setting: 'memory.entries',
      item: { name: t('memory.showMore', { count: found.length - shown.length }) },
      group: projectGroup,
      layout: 'custom',
      render: () => (
        <ShowMoreRow count={found.length - shown.length} onClick={() => setAllOf(selectedKey)} />
      ),
    })
  return { ...base, rows }
}
