import {
  Alert02Icon,
  Cancel01Icon,
  ComputerTerminal01Icon,
  Folder01Icon,
  Search01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { ImportableSession, Project } from '@shared/agent-host'
import type { AgentId, PromptCache } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { SegmentedControl } from '@renderer/components/segmented-control'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@renderer/components/ui/input-group'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
} from '@renderer/components/ui/select'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { useCacheLeft } from '@renderer/features/prompt-cache/cache-phase'
import { hostPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import {
  allSelected,
  formatImportCwd,
  hasMoreSessions,
  importKey,
  isSelectableForImport,
  sameFolder,
  selectedCountForAgent,
  sessionAgo,
  sessionListState,
  sourceCount,
  type AgentList,
  type ImportScope,
  type SourceCount,
} from './import-sessions-model'
import { useImportSessions } from './use-import-sessions'

/**
 * Sessions the agents already have for this folder or other paths (moved repos, worktrees), with
 * the agents in a rail and the shown agent's sessions beside it. Nothing is copied until the
 * chosen ones are imported into the target project.
 */
export function ImportSessionsDialog({
  project,
  open,
  onOpenChange,
}: {
  project: Project
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const {
    agents,
    hostProjects,
    projectHints,
    targetProject,
    scopedLists,
    scopes,
    query,
    setQuery,
    setChosen,
    selected,
    busy,
    failed,
    running,
    shown,
    shownStatus,
    canListAll,
    shownScope,
    shownList,
    visibleSessions,
    keys,
    toImport,
    handleOpenChange,
    changeTarget,
    changeScope,
    selectKeys,
    reload,
    loadMore,
    importSelected,
    forkSession,
    projectLabel,
  } = useImportSessions({ project, open, onOpenChange })

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        size="wide"
        showCloseButton={false}
        className="flex h-[min(600px,85svh)] flex-col overflow-hidden"
      >
        <DialogHeader>
          <DialogTitle>{t('import.title', { project: targetProject.name })}</DialogTitle>
          <DialogDescription>{t('import.description')}</DialogDescription>
        </DialogHeader>
        {hostProjects.length > 1 && (
          <div className="flex items-center gap-2">
            <span className="text-meta text-tertiary">{t('import.targetLabel')}</span>
            <Select value={targetProject.path} onValueChange={changeTarget} disabled={running}>
              <SelectTrigger
                size="sm"
                aria-label={t('import.targetProject')}
                className="max-w-[240px] phone:flex-1 phone:max-w-none"
              >
                <HugeiconsIcon
                  icon={Folder01Icon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="size-3.5 text-icon"
                />
                <span className="min-w-0 flex-1 truncate text-left">{targetProject.name}</span>
              </SelectTrigger>
              <SelectContent align="start" className="max-w-[280px]">
                <SelectGroup>
                  {hostProjects.map((p) => {
                    const hint = projectHints.get(p.path)
                    return (
                      <SelectItem key={p.path} value={p.path} title={hostPath(p.path)}>
                        <HugeiconsIcon
                          icon={Folder01Icon}
                          strokeWidth={1.9}
                          aria-hidden
                          className="size-3.5 text-icon"
                        />
                        <span className="truncate">{p.name}</span>
                        {hint && <span className="truncate text-meta text-tertiary">{hint}</span>}
                      </SelectItem>
                    )
                  })}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
        )}
        {agents.length === 0 || !shown ? (
          <div className="flex min-h-0 flex-1 items-center justify-center rounded-lg border border-subtle px-5">
            <p className="text-ui text-secondary">{t('import.noAgents')}</p>
          </div>
        ) : (
          <Tabs
            orientation="vertical"
            value={shown}
            onValueChange={(value: AgentId) => setChosen(value)}
            className="min-h-0 flex-1 flex-row gap-0 overflow-hidden rounded-lg border border-subtle phone:flex-col"
          >
            <TabsList
              variant="rail"
              aria-label={t('import.agents')}
              className="w-48 shrink-0 scroll-fade-y justify-start overflow-y-auto overscroll-contain p-2 group-data-vertical/tabs:h-auto phone:max-h-30 phone:w-full"
            >
              {agents.map((agent) => {
                const agentScope: ImportScope =
                  agent.capabilities.listAllSessions === true
                    ? (scopes[agent.id] ?? 'project')
                    : 'project'
                const activeList = scopedLists[agentScope][agent.id]
                const picked = selectedCountForAgent(agent.id, scopedLists, selected)
                return (
                  <SourceRow
                    key={agent.id}
                    agentId={agent.id}
                    name={agent.name}
                    count={sourceCount(agent.id, activeList, selected, picked)}
                    failed={!!activeList?.error}
                  />
                )
              })}
            </TabsList>
            <TabsContent
              value={shown}
              tabIndex={-1}
              className="flex min-h-0 min-w-0 flex-col border-l border-subtle phone:border-t phone:border-l-0"
            >
              <SessionList
                agentId={shown}
                agentName={shownStatus?.name ?? ''}
                list={shownList}
                sessions={visibleSessions}
                keys={keys}
                selected={selected}
                busy={busy}
                failed={failed}
                locked={running}
                canListAll={canListAll}
                scope={shownScope}
                query={query}
                targetProjectPath={targetProject.path}
                projectLabel={projectLabel}
                onScopeChange={(next) => changeScope(shown, next)}
                onQueryChange={setQuery}
                onSelect={selectKeys}
                onMore={(cursor) => loadMore(shown, shownScope, cursor)}
                onFork={(acpSessionId) => void forkSession(shown, acpSessionId)}
                onRetry={() => reload(shown, shownScope)}
              />
            </TabsContent>
          </Tabs>
        )}
        <DialogFooter>
          <Button variant="outline" size="md" onClick={() => handleOpenChange(false)}>
            {t('common:actions.cancel')}
          </Button>
          <Button
            size="md"
            disabled={running || toImport.length === 0}
            onClick={() => void importSelected()}
          >
            {running ? (
              <>
                <Spinner className="size-3.5" />
                {t('import.importing')}
              </>
            ) : toImport.length > 0 ? (
              t('import.importCount', { count: toImport.length })
            ) : (
              t('import.import')
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** An agent in the rail, with how many of its sessions can be imported, or are picked of those. */
function SourceRow({
  agentId,
  name,
  count,
  failed,
}: {
  agentId: AgentId
  name: string
  count: SourceCount | null
  failed: boolean
}) {
  const { t } = useTranslation('sidebar')
  const says = !count
    ? null
    : count.selected > 0
      ? t('import.sourcePicked', { selected: count.selected, count: count.importable })
      : count.importable > 0
        ? t(count.more ? 'import.sourceCanMore' : 'import.sourceCan', { count: count.importable })
        : count.more
          ? t('import.sourceMore')
          : t(count.empty ? 'import.sourceEmpty' : 'import.sourceNone')
  return (
    <TabsTrigger
      value={agentId}
      title={says ? `${name} · ${says}` : name}
      className="justify-start gap-2 rounded-md group-data-[variant=rail]/tabs-list:data-active:bg-selected dark:group-data-[variant=rail]/tabs-list:data-active:bg-selected"
    >
      <AgentMark agent={agentId} size={14} />
      <span className={cn('min-w-0 flex-1 truncate text-left', count?.empty && 'text-tertiary')}>
        {name}
      </span>
      {says && <span className="sr-only">{says}</span>}
      {failed ? (
        <HugeiconsIcon icon={Alert02Icon} strokeWidth={1.9} className="size-3.5 text-danger" />
      ) : !count ? (
        <Spinner className="size-3 text-tertiary" />
      ) : count.selected > 0 ? (
        <span aria-hidden className="shrink-0 text-xs font-medium text-control-on tabular">
          {count.selected}/{count.importable}
          {count.more && '+'}
        </span>
      ) : count.importable > 0 ? (
        <span aria-hidden className="shrink-0 text-xs text-tertiary tabular">
          {count.importable}
          {count.more && '+'}
        </span>
      ) : count.more ? (
        <span aria-hidden className="shrink-0 text-xs text-tertiary tabular">
          0+
        </span>
      ) : count.empty ? null : (
        <HugeiconsIcon icon={Tick02Icon} strokeWidth={1.9} className="size-3.5 text-tertiary" />
      )}
    </TabsTrigger>
  )
}

/** One agent's sessions: optional scope/filter bar, bulk select bar, and session rows. */
function SessionList({
  agentId,
  agentName,
  list,
  sessions,
  keys,
  selected,
  busy,
  failed,
  locked,
  canListAll,
  scope,
  query,
  targetProjectPath,
  projectLabel,
  onScopeChange,
  onQueryChange,
  onSelect,
  onMore,
  onFork,
  onRetry,
}: {
  agentId: AgentId
  agentName: string
  list: AgentList | undefined
  /** Visible sessions after any search filter. */
  sessions: readonly ImportableSession[]
  /** The visible sessions that can be picked. */
  keys: readonly string[]
  selected: ReadonlySet<string>
  busy: string | null
  failed: Record<string, string>
  locked: boolean
  canListAll: boolean
  scope: ImportScope
  query: string
  targetProjectPath: string
  projectLabel: (folderPath: string) => string
  onScopeChange: (scope: ImportScope) => void
  onQueryChange: (query: string) => void
  onSelect: (keys: readonly string[], on: boolean) => void
  onMore: (cursor: string) => void
  onFork: (acpSessionId: string) => void
  onRetry: () => void
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const trimmedQuery = query.trim()
  const filterBar = canListAll ? (
    <div className="flex flex-wrap items-center gap-2 border-b border-subtle px-4 py-2">
      <SegmentedControl
        size="small"
        value={scope}
        onChange={onScopeChange}
        aria-label={t('import.scopeLabel')}
        segments={[
          { value: 'project', label: t('import.scopeProject') },
          { value: 'all', label: t('import.scopeAll') },
        ]}
      />
      <InputGroup className="h-7 min-w-[150px] flex-1">
        <InputGroupAddon align="inline-start" className="pr-0">
          <HugeiconsIcon
            icon={Search01Icon}
            strokeWidth={1.9}
            aria-hidden
            className="size-3.5 text-tertiary"
          />
        </InputGroupAddon>
        <InputGroupInput
          value={query}
          disabled={locked}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder={t('import.searchPlaceholder')}
          aria-label={t('import.searchPlaceholder')}
          className="h-7 text-hint"
        />
        {query !== '' && (
          <InputGroupAddon align="inline-end" className="pl-0">
            <InputGroupButton
              size="icon-xs"
              disabled={locked}
              aria-label={t('import.clearSearch')}
              onClick={() => onQueryChange('')}
            >
              <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.9} className="size-3" />
            </InputGroupButton>
          </InputGroupAddon>
        )}
      </InputGroup>
    </div>
  ) : null

  const listState = sessionListState(list, sessions.length)
  if (listState === 'error') {
    return (
      <>
        {filterBar}
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-ui text-balance text-danger">{list?.error}</p>
          <Button variant="outline" size="sm" onClick={onRetry}>
            {t('common:actions.retry')}
          </Button>
        </div>
      </>
    )
  }
  if (listState === 'loading') {
    return (
      <>
        {filterBar}
        <div className="flex flex-col px-2 pt-2">
          {[0.62, 0.48, 0.55, 0.4].map((width) => (
            <div key={width} className="flex h-9 items-center gap-2.5 px-2">
              <Skeleton className="size-4 rounded-sm" />
              <Skeleton className="h-3" style={{ width: `${width * 100}%` }} />
            </div>
          ))}
        </div>
      </>
    )
  }
  if (listState === 'empty_more') {
    return (
      <>
        {filterBar}
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-ui text-secondary">
            {t(scope === 'all' ? 'import.noSessionsAllYet' : 'import.noSessionsYet', {
              agent: agentName,
            })}
          </p>
          <div className="flex items-center gap-2">
            {list?.nextCursor && (
              <Button
                variant="outline"
                size="sm"
                disabled={locked || list.loading}
                onClick={() => list.nextCursor && onMore(list.nextCursor)}
              >
                {list.loading && <Spinner className="size-3" />}
                {t('import.showMore')}
              </Button>
            )}
            {canListAll && scope === 'project' && (
              <Button
                variant="ghost"
                size="sm"
                disabled={locked}
                onClick={() => onScopeChange('all')}
              >
                {t('import.browseAllFolders')}
              </Button>
            )}
          </div>
        </div>
      </>
    )
  }
  if (listState === 'empty') {
    return (
      <>
        {filterBar}
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-ui text-secondary">
            {t(scope === 'all' ? 'import.noSessionsAll' : 'import.noSessions', {
              agent: agentName,
            })}
          </p>
          {canListAll && scope === 'project' && (
            <Button variant="outline" size="sm" onClick={() => onScopeChange('all')}>
              {t('import.browseAllFolders')}
            </Button>
          )}
        </div>
      </>
    )
  }

  const picked = keys.filter((key) => selected.has(key)).length
  const inKettu = sessions.filter((s) => s.imported).length
  const more = hasMoreSessions(list) || Boolean(list?.loading)
  const selectLabel = trimmedQuery
    ? t('import.selectMatching', { count: keys.length })
    : t(more ? 'import.selectShown' : 'import.selectAll', { count: keys.length })

  return (
    <>
      {filterBar}
      {listState === 'no_match' ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-ui text-secondary">{t('import.noMatch', { query: trimmedQuery })}</p>
          <div className="flex items-center gap-2">
            {more && (
              <Button
                variant="outline"
                size="sm"
                disabled={locked || Boolean(list?.loading) || !list?.nextCursor}
                onClick={() => list?.nextCursor && onMore(list.nextCursor)}
              >
                {list?.loading && <Spinner className="size-3" />}
                {t('import.showMore')}
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => onQueryChange('')}>
              {t('import.clearSearch')}
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex h-9.5 shrink-0 items-center gap-2.5 border-b border-subtle px-4 text-control">
            {keys.length > 0 ? (
              <label className="flex min-w-0 items-center gap-2.5 text-secondary">
                <Checkbox
                  checked={allSelected(keys, selected)}
                  indeterminate={picked > 0 && picked < keys.length}
                  disabled={locked}
                  onCheckedChange={(on) => onSelect(keys, on)}
                />
                <span className="truncate">{selectLabel}</span>
              </label>
            ) : (
              <span className="truncate text-tertiary">{t('import.nothingLeft')}</span>
            )}
            <span className="flex-1" />
            {inKettu > 0 && keys.length > 0 && (
              <span className="shrink-0 text-meta text-tertiary tabular">
                {t('import.inKettu', { count: inKettu })}
              </span>
            )}
          </div>
          <ul className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain p-2">
            {sessions.map((s) => {
              const key = importKey(agentId, s.acpSessionId)
              const showCwd =
                Boolean(s.cwd) &&
                (scope === 'all' || !sameFolder(s.cwd, hostPath(targetProjectPath)))
              return (
                <li key={s.acpSessionId}>
                  <SessionRow
                    session={s}
                    showCwd={showCwd}
                    targetProjectPath={targetProjectPath}
                    projectLabel={projectLabel}
                    checked={selected.has(key)}
                    busy={busy === key}
                    failure={failed[key]}
                    locked={locked}
                    onSelect={(on) => onSelect([key], on)}
                    onFork={() => onFork(s.acpSessionId)}
                  />
                </li>
              )
            })}
            {more ? (
              <li className="px-0.5 pt-1.5">
                <Button
                  variant="ghost"
                  size="xs"
                  className="text-secondary"
                  disabled={locked || Boolean(list?.loading)}
                  onClick={() => list?.nextCursor && onMore(list.nextCursor)}
                >
                  {list?.loading && <Spinner className="size-3" />}
                  {t('import.showMore')}
                </Button>
              </li>
            ) : null}
          </ul>
        </>
      )}
    </>
  )
}

/**
 * A listed session. Only one that can be imported has a checkbox; one already in Kettu and one a
 * terminal still has open show a quiet mark in its place.
 */
function SessionRow({
  session,
  showCwd,
  targetProjectPath,
  projectLabel,
  checked,
  busy,
  failure,
  locked,
  onSelect,
  onFork,
}: {
  session: ImportableSession
  showCwd: boolean
  targetProjectPath: string
  projectLabel: (folderPath: string) => string
  checked: boolean
  busy: boolean
  failure: string | undefined
  locked: boolean
  onSelect: (on: boolean) => void
  onFork: () => void
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const pickable = isSelectableForImport(session)
  const held = !session.imported && Boolean(session.held)
  const ago = session.updatedAt ? sessionAgo(Date.parse(session.updatedAt)) : null
  const state = session.imported
    ? session.importedProjectPath && !sameFolder(session.importedProjectPath, targetProjectPath)
      ? t('import.importedIn', { project: projectLabel(session.importedProjectPath) })
      : t('import.imported')
    : held
      ? t('import.held')
      : null
  const Row = pickable ? 'label' : 'div'
  return (
    <Row
      className={cn(
        'flex min-h-9 gap-2.5 rounded-md px-2',
        showCwd ? 'items-start py-1.5' : 'items-center',
        pickable && 'hover:bg-hover',
      )}
      title={held ? t('import.heldTip') : undefined}
    >
      {pickable ? (
        <Checkbox
          checked={checked}
          disabled={locked}
          onCheckedChange={onSelect}
          className={showCwd ? 'mt-0.5' : undefined}
        />
      ) : (
        <HugeiconsIcon
          icon={session.imported ? Tick02Icon : ComputerTerminal01Icon}
          strokeWidth={1.9}
          aria-hidden
          className={cn('size-4 shrink-0 text-tertiary', showCwd && 'mt-0.5')}
        />
      )}
      <span className={cn('flex min-w-0 flex-1 flex-col', showCwd ? 'gap-0.5' : 'py-1.5')}>
        <span
          className={cn(
            'truncate text-ui',
            session.imported ? 'text-tertiary' : held ? 'text-secondary' : 'text-foreground',
          )}
        >
          {session.title ?? t('common:untitledSession')}
        </span>
        {showCwd && session.cwd && (
          <span
            className="flex min-w-0 items-center gap-1 text-meta text-tertiary"
            title={session.cwd}
          >
            <HugeiconsIcon
              icon={Folder01Icon}
              strokeWidth={1.9}
              aria-hidden
              className="size-3 shrink-0 opacity-70"
            />
            <span className="min-w-0 truncate font-mono">{formatImportCwd(session.cwd)}</span>
          </span>
        )}
        {failure && <span className="line-clamp-2 text-meta text-danger">{failure}</span>}
      </span>
      {busy ? (
        <Spinner className={cn('size-3.5 text-tertiary', showCwd && 'mt-0.5')} />
      ) : (
        <span className={cn('flex shrink-0 items-center gap-2', showCwd && 'mt-0.5')}>
          {pickable && session.cache?.ttl ? <CacheLeft cache={session.cache} /> : null}
          {(state ?? ago) && (
            <span
              className={cn(
                'shrink-0 text-meta whitespace-nowrap text-tertiary tabular',
                // On a phone the terminal mark and Fork say it, and the title needs the room.
                held && 'phone:hidden',
              )}
            >
              {[state, held ? null : ago].filter(Boolean).join(' · ')}
            </span>
          )}
          {held && (
            <Button variant="outline" size="xs" disabled={locked} onClick={onFork}>
              {t('import.fork')}
            </Button>
          )}
        </span>
      )}
    </Row>
  )
}

/** The time left on a listed session's prompt cache, while it lasts. */
function CacheLeft({ cache }: { cache: PromptCache }) {
  const { t } = useTranslation('sidebar')
  const expiresAt = cache.ttl ? cache.lastRequestAt + cache.ttl : null
  const minutes = useCacheLeft(expiresAt, (left) => Math.ceil(left / 60_000))
  if (!minutes) return null
  return (
    <span className="shrink-0 rounded-md bg-subtle px-1.5 py-0.5 text-meta whitespace-nowrap text-secondary tabular">
      {t('import.cacheLeft', { count: minutes })}
    </span>
  )
}
