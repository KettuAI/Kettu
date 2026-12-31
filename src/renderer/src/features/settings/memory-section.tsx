import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { MemoryEntry, MemoryProject, MemoryScope } from '@shared/memory'
import { BUILTIN_MEMORY_BACKEND_ID } from '@shared/plugin-memory'
import { MEMORY_GLYPH } from '@renderer/features/session/entries/tool-call-model'
import { useHostContext } from '@renderer/lib/host-features'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  ALL_MEMORY_PROJECTS,
  chooseMemoryProject,
  useMemoryProject,
  useMemoryProvidersQueueState,
} from '@renderer/stores/memory'
import { openSettingsItem, openSettingsRow, useViewStore } from '@renderer/stores/view'
import {
  useAllProjectMemories,
  useMemoryEntries,
  useMemoryOverview,
  useMemoryQuery,
  type ProjectMemoryItem,
} from './memory-data'
import { lazyPart } from '@renderer/components/lazy-part'
import { memoryItemKey } from './memory-items'
import { ReadFailed } from './memory-page'

const MemoryEntryPage = lazyPart(() =>
  import('./memory-page').then((m) => ({ default: m.MemoryEntryPage })),
)
import {
  backendDisplayName,
  countLayerOverrides,
  resolveLayerStatus,
  resolveProvidersConfig,
} from './memory-providers'
import {
  AddButton,
  AddProjectButton,
  BotMemorySwitch,
  DegradedLayerCard,
  EmptyAllProjects,
  EmptyLayer,
  EntryRow,
  ImportNotice,
  LayerSourcePill,
  LoadMoreRow,
  MemoryDefaultProviderRow,
  MemoryNoPluginProviderRow,
  MemoryFailed,
  MemoryPending,
  MemoryPerLayerProvidersRow,
  MemorySearch,
  MemorySwitch,
  NoMatches,
  NoProjects,
  PendingRow,
  ProjectPicker,
  ProjectsFailed,
  ShowMoreRow,
} from './memory-rows'
import type { GroupDef, RowDef, SectionDef } from './model'
import { GroupNote } from './rows'

const GLOBAL: MemoryScope = { layer: 'global' }
/** A layer longer than this lists its latest `SHORT` entries and a row that shows the rest. */
const LONG = 12
const SHORT = 10

function group(id: string, label: string, extra?: Omit<GroupDef, 'id' | 'label'>): GroupDef {
  return { id, label, ...extra }
}

/**
 * Settings > Memory: the switch and provider routing controls, then global memory and either all
 * non-empty projects or one project's entries, each opening a page of its own; an offer to import
 * what agents remember on their own while there is any.
 */
export function useMemorySection(): SectionDef {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const { hostId } = useHostScope()
  // Fetch memory.overview / memory.list only while Settings > Memory is open to avoid scanning
  // project memory directories when viewing unrelated settings sections.
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'memory')
  const overview = useMemoryOverview(active)
  const read = overview.value

  const queueState = useMemoryProvidersQueueState(hostId)
  const providers = useMemo(
    () => queueState.effective ?? resolveProvidersConfig(read),
    [queueState.effective, read],
  )
  const availableBackends = useMemo(() => read?.availableBackends ?? [], [read?.availableBackends])
  const globalStatus = useMemo(() => resolveLayerStatus(read, 'global'), [read])
  const projectStatus = useMemo(() => resolveLayerStatus(read, 'project'), [read])
  const botStatus = useMemo(() => resolveLayerStatus(read, 'bot'), [read])
  const layersMap = useMemo(
    () => ({ global: globalStatus, project: projectStatus, bot: botStatus }),
    [globalStatus, projectStatus, botStatus],
  )

  const overrideCount = countLayerOverrides(providers)
  const [perLayerOverride, setPerLayerOverride] = useState<boolean | null>(null)
  const perLayerExpanded = perLayerOverride ?? overrideCount > 0

  const globalIsExternal = globalStatus.backendId !== BUILTIN_MEMORY_BACKEND_ID
  const globalIsReady = globalStatus.state === 'ready'
  const globalCanWrite = globalIsReady && (globalStatus.capabilities?.write ?? true)
  const projectIsExternal = projectStatus.backendId !== BUILTIN_MEMORY_BACKEND_ID
  const projectIsReady = projectStatus.state === 'ready'
  const projectCanWrite = projectIsReady && (projectStatus.capabilities?.write ?? true)

  const projects = useMemo(() => read?.projects ?? [], [read?.projects])
  // A project whose memory could not be counted may have entries: reading it tells what is wrong.
  const nonEmptyProjects = useMemo(
    () => projects.filter((p) => p.count > 0 || p.countUnknown),
    [projects],
  )
  const totalProjectCount = useMemo(() => projects.reduce((sum, p) => sum + p.count, 0), [projects])
  const chosen = useMemoryProject(hostId)
  const hasChosenProject = chosen !== null && projects.some((p) => p.path === chosen)
  const allSelected =
    !projectIsExternal &&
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

  const [query, setQuery] = useState('')
  // Kept per selected view key, so switching projects starts folded again.
  const [allOf, setAllOf] = useState<string | null>(null)

  const list = useMemoryEntries(!projectIsExternal && projectIsReady ? projectScope : null)
  const allList = useAllProjectMemories(
    active && !projectIsExternal && projectIsReady && allSelected ? nonEmptyProjects : null,
  )
  const globalQuery = useMemoryQuery(GLOBAL, query, {
    enabled: active && read !== null && globalIsExternal && globalIsReady,
  })
  const projectQuery = useMemoryQuery(projectScope, query, {
    enabled:
      active && read !== null && projectIsExternal && projectIsReady && projectScope !== null,
  })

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
  const botSwitchRow = { id: 'bot-enabled', setting: 'memory.botEnabled' as const }

  const hasExternalConfigured =
    providers.defaultBackend !== BUILTIN_MEMORY_BACKEND_ID || overrideCount > 0
  const showProviderControls = availableBackends.length > 0 || hasExternalConfigured

  const providerSearchRows = (allowExpand: boolean): RowDef[] => {
    const openOverride = (layer: 'global' | 'project' | 'bot') => () => {
      if (allowExpand) {
        setPerLayerOverride(true)
        openSettingsRow('memory', null, `providers-${layer}`)
      } else {
        openSettingsRow('memory', null, 'providers')
      }
    }
    return [
      {
        id: 'providers-global',
        setting: 'memory.layerOverrides.global',
        searchOnly: true,
        open: openOverride('global'),
        render: () => null,
      },
      {
        id: 'providers-project',
        setting: 'memory.layerOverrides.project',
        searchOnly: true,
        open: openOverride('project'),
        render: () => null,
      },
      {
        id: 'providers-bot',
        setting: 'memory.layerOverrides.bot',
        searchOnly: true,
        open: openOverride('bot'),
        render: () => null,
      },
    ]
  }

  if (read === null) {
    return {
      ...base,
      rows: [
        { ...switchRow, searchOnly: true, render: () => null },
        { ...botSwitchRow, searchOnly: true, render: () => null },
        { id: 'providers', setting: 'memory.defaultBackend', searchOnly: true, render: () => null },
        ...providerSearchRows(false),
      ],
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

  const loadFailed = (error: string) => t('memory.loadFailed', { error })
  const failedRow = (id: string, within: GroupDef, render: RowDef['render']): RowDef => ({
    id,
    setting: 'memory.entries',
    unsearched: true,
    group: within,
    layout: 'custom',
    render,
  })

  const stateGroup = group('state', t('memory.switch.name'), {
    unlabeled: true,
    note:
      read.importable > 0 ? (
        <ImportNotice importable={read.importable} overview={read} />
      ) : undefined,
  })

  const botEnabled = read.botEnabled ?? read.enabled
  const supportsIndependentBotMemory = read.botEnabled !== undefined
  const anyMemoryEnabled = read.enabled || botEnabled

  const rows: RowDef[] = [
    {
      ...switchRow,
      description: t(
        read.enabled
          ? 'memory.switch.on'
          : botEnabled
            ? 'memory.switch.offBotOn'
            : 'memory.switch.off',
      ),
      group: stateGroup,
      render: () => <MemorySwitch enabled={read.enabled} />,
    },
    supportsIndependentBotMemory
      ? {
          ...botSwitchRow,
          description: t(
            botEnabled
              ? read.enabled
                ? 'memory.botSwitch.on'
                : 'memory.botSwitch.onIndependent'
              : 'memory.botSwitch.off',
          ),
          group: stateGroup,
          render: () => <BotMemorySwitch enabled={botEnabled} />,
        }
      : { ...botSwitchRow, searchOnly: true, render: () => null },
  ]

  if (anyMemoryEnabled) {
    if (showProviderControls) {
      rows.push({
        id: 'providers',
        setting: 'memory.defaultBackend',
        group: stateGroup,
        layout: 'custom',
        render: () => (
          <MemoryDefaultProviderRow
            providers={providers}
            backends={availableBackends}
            onAutoExpandPerLayer={() => setPerLayerOverride(true)}
          />
        ),
      })
      rows.push({
        id: 'providers-layers',
        setting: 'memory.layerOverrides.global',
        unsearched: true,
        group: stateGroup,
        layout: 'custom',
        render: () => (
          <MemoryPerLayerProvidersRow
            providers={providers}
            backends={availableBackends}
            layers={layersMap}
            expanded={perLayerExpanded}
            onToggle={() => setPerLayerOverride(!perLayerExpanded)}
          />
        ),
      })
      rows.push(...providerSearchRows(true))
    } else {
      rows.push({
        id: 'providers',
        setting: 'memory.defaultBackend',
        group: stateGroup,
        layout: 'custom',
        render: () => <MemoryNoPluginProviderRow />,
      })
      rows.push(...providerSearchRows(false))
    }
  } else {
    rows.push(
      { id: 'providers', setting: 'memory.defaultBackend', searchOnly: true, render: () => null },
      ...providerSearchRows(false),
    )
  }

  const hasSemanticSearch =
    (globalIsReady && Boolean(globalStatus.capabilities?.semanticSearch)) ||
    (projectIsReady && Boolean(projectStatus.capabilities?.semanticSearch))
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
    render: () => <MemorySearch value={query} onChange={setQuery} semantic={hasSemanticSearch} />,
  })

  const builtinOption = t('memory.providers.builtinOption')

  // ---- Global layer
  const globalProviderName = backendDisplayName(
    globalStatus.backendId,
    availableBackends,
    builtinOption,
  )
  const externalGlobalItems =
    globalQuery.items !== null
      ? globalQuery.items
      : needle === '' && !globalQuery.error && read.global.length > 0
        ? read.global
        : null
  const globalDisplayCount = globalIsExternal
    ? globalIsReady
      ? (globalQuery.total ??
        (externalGlobalItems && externalGlobalItems.length > 0
          ? externalGlobalItems.length
          : undefined))
      : undefined
    : read.global.length > 0
      ? read.global.length
      : undefined
  const globalHasItems = globalIsExternal
    ? Boolean(externalGlobalItems && externalGlobalItems.length > 0)
    : read.global.length > 0

  const globalGroup = group('global', t('memory.global.group'), {
    count: globalDisplayCount && globalDisplayCount > 0 ? globalDisplayCount : undefined,
    badge: globalIsExternal ? (
      <LayerSourcePill status={globalStatus} backends={availableBackends} />
    ) : undefined,
    actions: globalCanWrite && globalHasItems ? <AddButton scope={GLOBAL} /> : undefined,
    note: globalIsExternal ? (
      <GroupNote>
        {t('memory.providers.syncBoundaryNote', { provider: globalProviderName })}
      </GroupNote>
    ) : undefined,
  })

  if (globalIsExternal && !globalIsReady) {
    rows.push({
      id: 'global-degraded',
      setting: 'memory.entries',
      item: { name: globalProviderName },
      group: globalGroup,
      layout: 'custom',
      render: () => (
        <DegradedLayerCard
          layer="global"
          status={globalStatus}
          providers={providers}
          backends={availableBackends}
        />
      ),
    })
  } else if (globalIsExternal) {
    const { error, moreFailed, retry } = globalQuery
    if (externalGlobalItems !== null && error !== null) {
      rows.push(
        failedRow('global-failed', globalGroup, () => (
          <MemoryFailed
            error={error}
            text={moreFailed ? loadFailed(error) : undefined}
            onRetry={retry}
          />
        )),
      )
    }
    if (externalGlobalItems === null) {
      rows.push({
        id: 'global-state',
        setting: 'memory.entries',
        item: { name: t('memory.global.group') },
        group: globalGroup,
        layout: 'custom',
        render: () =>
          globalQuery.error === null ? (
            <PendingRow />
          ) : (
            <MemoryFailed
              error={globalQuery.error}
              text={loadFailed(globalQuery.error)}
              onRetry={globalQuery.retry}
            />
          ),
      })
    } else if (externalGlobalItems.length === 0) {
      rows.push({
        id: needle === '' ? 'global-add' : 'global-no-matches',
        setting: 'memory.entries',
        item: {
          name: needle === '' ? t('memory.add') : t('memory.search.none', { query: query.trim() }),
        },
        group: globalGroup,
        layout: 'custom',
        render: () =>
          needle === '' ? (
            <EmptyLayer scope={GLOBAL} projectName="" canWrite={globalCanWrite} />
          ) : (
            <NoMatches query={query.trim()} />
          ),
      })
    } else {
      rows.push(...externalGlobalItems.map((entry) => entryRow(GLOBAL, entry, globalGroup)))
      if ((error === null || moreFailed) && globalQuery.hasMore) {
        rows.push({
          id: 'global-more',
          setting: 'memory.entries',
          unsearched: true,
          group: globalGroup,
          layout: 'custom',
          render: () => (
            <LoadMoreRow loading={globalQuery.loadingMore} onClick={globalQuery.loadMore} />
          ),
        })
      }
    }
  } else {
    const { error, retry } = overview
    if (error !== null) {
      rows.push(
        failedRow('global-failed', globalGroup, () => (
          <MemoryFailed error={error} onRetry={retry} />
        )),
      )
    }
    rows.push(
      ...read.global.map((entry) =>
        matches(entry)
          ? entryRow(GLOBAL, entry, globalGroup)
          : hiddenRow(GLOBAL, entry, globalGroup),
      ),
    )
    if (read.global.length === 0 && needle === '') {
      rows.push({
        id: 'global-add',
        setting: 'memory.entries',
        item: { name: t('memory.add') },
        group: globalGroup,
        layout: 'custom',
        render: () => <EmptyLayer scope={GLOBAL} projectName="" canWrite={globalCanWrite} />,
      })
    }
  }

  // ---- Project layer
  const projectProviderName = backendDisplayName(
    projectStatus.backendId,
    availableBackends,
    builtinOption,
  )
  const selectedKey = allSelected ? ALL_MEMORY_PROJECTS : (project?.path ?? null)
  const items: ProjectMemoryItem[] | null = projectIsExternal
    ? project && projectQuery.items !== null
      ? projectQuery.items.map((entry) => ({ project, entry }))
      : null
    : allSelected
      ? (allList.value?.items ?? null)
      : project && list.value !== null
        ? list.value.map((entry) => ({ project, entry }))
        : null
  const listError = projectIsExternal
    ? projectQuery.error
    : allSelected
      ? allList.error
      : list.error
  const retryList = projectIsExternal
    ? projectQuery.retry
    : allSelected
      ? allList.retry
      : list.retry
  const projectCount = projectIsExternal
    ? projectIsReady
      ? (projectQuery.total ?? (items && items.length > 0 ? items.length : undefined))
      : undefined
    : items !== null
      ? items.length > 0
        ? items.length
        : undefined
      : allSelected && totalProjectCount > 0
        ? totalProjectCount
        : undefined

  const projectGroup = group('project', t('memory.project.group'), {
    count: projectCount && projectCount > 0 ? projectCount : undefined,
    badge: projectIsExternal ? (
      <LayerSourcePill status={projectStatus} backends={availableBackends} />
    ) : undefined,
    actions:
      projectIsReady && selectedKey !== null ? (
        <>
          <ProjectPicker projects={projects} value={selectedKey} />
          {projectCanWrite &&
            items &&
            items.length > 0 &&
            (allSelected ? (
              <AddProjectButton projects={projects} onBeforeAdd={preserveAllProjects} />
            ) : (
              projectScope && <AddButton scope={projectScope} />
            ))}
        </>
      ) : undefined,
    note: projectIsExternal ? (
      <GroupNote>
        {t('memory.providers.syncBoundaryNote', { provider: projectProviderName })}
      </GroupNote>
    ) : undefined,
  })

  if (projectIsExternal && !projectIsReady) {
    rows.push({
      id: 'project-degraded',
      setting: 'memory.entries',
      item: { name: projectProviderName },
      group: projectGroup,
      layout: 'custom',
      render: () => (
        <DegradedLayerCard
          layer="project"
          status={projectStatus}
          providers={providers}
          backends={availableBackends}
        />
      ),
    })
    return { ...base, rows }
  }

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
        listError === null ? (
          <PendingRow />
        ) : (
          <MemoryFailed error={listError} text={loadFailed(listError)} onRetry={retryList} />
        ),
    })
    return { ...base, rows }
  }

  // Above whatever the list shows, since that is only what could be read.
  const failedProjects = allSelected ? (allList.value?.failed ?? []) : []
  if (listError !== null) {
    rows.push(
      failedRow('project-failed', projectGroup, () => (
        <MemoryFailed
          error={listError}
          text={projectIsExternal && projectQuery.moreFailed ? loadFailed(listError) : undefined}
          onRetry={retryList}
        />
      )),
    )
  } else if (failedProjects.length > 0) {
    rows.push(
      failedRow('project-failed', projectGroup, () => (
        <ProjectsFailed failed={failedProjects} onRetry={retryList} />
      )),
    )
  }
  if (items.length === 0) {
    if ((projectIsExternal || allSelected) && needle !== '') {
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
    // Not "nothing yet" while some projects could not be read.
    if (failedProjects.length > 0) return { ...base, rows }
    rows.push({
      id: 'project-add',
      setting: 'memory.entries',
      item: { name: t('memory.add') },
      group: projectGroup,
      layout: 'custom',
      render: () =>
        allSelected || !project || !projectScope ? (
          <EmptyAllProjects
            projects={projects}
            canWrite={projectCanWrite}
            onBeforeAdd={preserveAllProjects}
          />
        ) : (
          <EmptyLayer scope={projectScope} projectName={project.name} canWrite={projectCanWrite} />
        ),
    })
    return { ...base, rows }
  }

  if (projectIsExternal) {
    rows.push(
      ...items.map((item) =>
        entryRow({ layer: 'project', project: item.project.path }, item.entry, projectGroup),
      ),
    )
    if ((projectQuery.error === null || projectQuery.moreFailed) && projectQuery.hasMore) {
      rows.push({
        id: 'project-more',
        setting: 'memory.entries',
        unsearched: true,
        group: projectGroup,
        layout: 'custom',
        render: () => (
          <LoadMoreRow loading={projectQuery.loadingMore} onClick={projectQuery.loadMore} />
        ),
      })
    }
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
  if (short) {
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
  }
  return { ...base, rows }
}
