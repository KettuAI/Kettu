// The rows of the archived list, drawn in batches while the page is idle.

import { Fragment, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  ArrowDown01Icon,
  ArrowMoveDownRightIcon,
  ArrowRight01Icon,
  Delete02Icon,
  FolderMinusIcon,
  GitBranchIcon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { createArchivedActionGuard, type ArchivedAsyncAction } from '@shared/archived-actions'
import type { TaskSummary } from '@shared/workflow'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { toast } from '@renderer/components/ui/toast'
import { useNearView } from '@renderer/features/session/media/near-view'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { TaskRing } from '@renderer/features/tasks/task-ring'
import { fullTime, mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { hostPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { openTask } from '@renderer/stores/view'
import {
  formatArchivedWhen,
  highlightMatches,
  type ArchivedDateBucket,
  type ArchivedEntry,
  type ArchivedGroupBy,
  type ArchivedProjectEntry,
} from './archived-model'
import { ControlError, IconAction, LoadingDots, SetButton } from './controls'
import { attachArchivedGlide } from './settings-glide'

const IDLE_BATCH = 30

const IDLE_WAIT_MS = 50

const toDraw = new Set<() => void>()

let drawing = false

function whenIdle(run: () => void): void {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: IDLE_WAIT_MS })
  else setTimeout(run, IDLE_WAIT_MS)
}

function drawWhenIdle(draw: () => void): () => void {
  toDraw.add(draw)
  if (!drawing) {
    drawing = true
    whenIdle(drawBatch)
  }
  return () => toDraw.delete(draw)
}

function drawBatch(): void {
  let drawn = 0
  for (const draw of toDraw) {
    if (drawn++ === IDLE_BATCH) break
    toDraw.delete(draw)
    draw()
  }
  drawing = toDraw.size > 0
  if (drawing) whenIdle(drawBatch)
}

function Highlight({ text, query }: { text: string; query: string }) {
  const parts = highlightMatches(text, query)
  if (parts.length === 1 && !parts[0]!.match) return <>{text}</>
  return (
    <>
      {parts.map((part, i) =>
        part.match ? <mark key={i}>{part.text}</mark> : <Fragment key={i}>{part.text}</Fragment>,
      )}
    </>
  )
}

export function ArchivedProjectCard({
  entry,
  hostId,
  now,
  away,
  expanded,
  loaded,
  loading,
  retrying,
  loadError,
  loadingMore,
  loadMoreError,
  onToggle,
  onRetry,
  onLoadMore,
  onOpenSession,
  onRestore,
  onRemove,
}: {
  entry: ArchivedProjectEntry
  hostId: string | null
  now: number
  away: boolean
  expanded: boolean
  loaded: boolean
  loading: boolean
  retrying: boolean
  loadError: string | null
  loadingMore: boolean
  loadMoreError: string | null
  onToggle: () => void
  onRetry: () => void
  onLoadMore: () => void
  onOpenSession: (summary: SessionSummary, hasSubSessions: boolean) => void
  onRestore: ArchivedAsyncAction
  onRemove: () => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const [restoreAction] = useState(createArchivedActionGuard)
  const restoring = useSyncExternalStore(restoreAction.subscribe, restoreAction.isPending)
  const { project, sessions } = entry
  const folderTitle = entry.folders.map(hostPath).join('\n')

  const moreFooter = entry.hasMore ? (
    <div className="k-ar-proj__more" data-archived-project-more={project.path}>
      <span className="k-ar-proj__more-info">
        <span className="k-num">
          {entry.sessionCount > sessions.length
            ? t('archived.projectShowingOf', {
                shown: sessions.length,
                total: entry.sessionCount,
              })
            : t('archived.projectShowingMore', { count: sessions.length })}
        </span>
        {loadMoreError !== null && !loadingMore && <ControlError error={loadMoreError} wrap />}
      </span>
      {loadMoreError !== null && !loadingMore ? (
        !away && (
          <SetButton size="sm" disabled={loading} onClick={onLoadMore}>
            {t('common:actions.retry')}
          </SetButton>
        )
      ) : (
        <SetButton size="sm" disabled={away || loading} loading={loadingMore} onClick={onLoadMore}>
          {t('archived.projectLoadMore')}
        </SetButton>
      )}
    </div>
  ) : null

  const handleRestore = () =>
    restoreAction.run(onRestore, {
      canRun: () => !away,
      onError: (error) => toast(errorMessage(error)),
    })

  return (
    <div ref={attachArchivedGlide} className="k-ar-proj" data-archived-project={project.path}>
      <div className="k-ar-proj__head">
        <button
          type="button"
          className="k-ar-proj__toggle"
          aria-expanded={expanded}
          aria-label={t(expanded ? 'archived.collapseProject' : 'archived.expandProject', {
            name: project.name,
          })}
          onClick={onToggle}
        >
          <span className="k-ar-gh__fold" aria-hidden="true">
            <Icon icon={expanded ? ArrowDown01Icon : ArrowRight01Icon} size={12} />
          </span>
          <ProjectMark icon={project.icon} size={16} fallback="folder-glyph" />
          <span className="k-ar-proj__meta">
            <span className="k-ar-proj__name-line">
              <span className="k-ar-proj__name">{project.name}</span>
              {project.missing && <span className="k-ar-kids">{t('archived.projectMissing')}</span>}
            </span>
            <span className="k-ar-proj__path" title={folderTitle}>
              {hostPath(project.path)}
            </span>
          </span>
          <span className="k-ar-kids k-num">
            {t('archived.count', { count: entry.sessionCount })}
          </span>
        </button>

        <span
          className="k-ar-when k-num"
          title={t('archived.projectArchivedAt', { when: fullTime(entry.archivedAt) })}
        >
          {mediumAgo(entry.archivedAt, now)}
        </span>

        <span className="k-ar-proj__acts">
          <SetButton
            size="sm"
            disabled={away}
            loading={restoring}
            icon={<Icon icon={Undo02Icon} size={13} />}
            onClick={() => void handleRestore()}
          >
            {t('archived.restoreProject')}
          </SetButton>
          <IconAction
            label={t('archived.removeProject')}
            icon={FolderMinusIcon}
            danger
            disabled={away || restoring}
            onClick={() => {
              if (away || restoreAction.isPending()) return
              onRemove()
            }}
          />
        </span>
      </div>

      {expanded && (
        <div className="k-ar-proj__sessions">
          {sessions.length > 0 ? (
            <>
              {sessions.map((item) => (
                <div
                  key={item.summary.id}
                  className="k-ar-row"
                  data-archived-project-session={item.summary.id}
                >
                  <button
                    type="button"
                    className="k-ar-hit"
                    aria-label={t('archived.openRow', { title: item.title })}
                    onClick={() => onOpenSession(item.summary, item.subSessionCount > 0)}
                  />
                  <span className="k-ar-lead">
                    <AgentMark agent={item.agentId} size={16} hostId={hostId} />
                  </span>
                  <span className="k-ar-title" title={item.title}>
                    {item.title}
                  </span>
                  {item.summary.bot && (
                    <ArchivedBotBadge bot={item.summary.bot} moved={item.summary.botMoved} />
                  )}
                  {item.subSessionCount > 0 && (
                    <span className="k-ar-kids">
                      <Icon icon={ArrowRight01Icon} size={11} />
                      {t('archived.subSessions', { count: item.subSessionCount })}
                    </span>
                  )}
                  {item.sessionArchived && (
                    <span className="k-ar-kids">{t('archived.projectSessionArchived')}</span>
                  )}
                  <span className="k-ar-sp" />
                  {item.branch !== null && (
                    <span className="k-ar-br" title={item.branch}>
                      <Icon icon={GitBranchIcon} size={12} />
                      <span className="k-ar-br__t">{item.branch}</span>
                    </span>
                  )}
                  <span className="k-ar-when k-num" title={fullTime(item.updatedAt)}>
                    {mediumAgo(item.updatedAt, now)}
                  </span>
                </div>
              ))}
              {loading && (!loaded || retrying) ? (
                <div className="k-ar-proj__empty">
                  <LoadingDots />
                </div>
              ) : loadError !== null ? (
                <div className="k-ar-proj__empty">
                  <ControlError error={loadError} wrap />
                  {!away && (
                    <SetButton size="sm" onClick={onRetry}>
                      {t('common:actions.retry')}
                    </SetButton>
                  )}
                </div>
              ) : (
                moreFooter
              )}
            </>
          ) : loading ? (
            <div className="k-ar-proj__empty">
              <LoadingDots />
            </div>
          ) : loadError !== null ? (
            <div className="k-ar-proj__empty">
              <ControlError error={loadError} wrap />
              {!away && (
                <SetButton size="sm" onClick={onRetry}>
                  {t('common:actions.retry')}
                </SetButton>
              )}
            </div>
          ) : moreFooter ? (
            moreFooter
          ) : (
            <div className="k-ar-proj__empty">{t('archived.projectNoSessions')}</div>
          )}
        </div>
      )}
    </div>
  )
}

export function ArchivedRow({
  entry,
  mode,
  bucket,
  query,
  hostId,
  now,
  eager,
  selecting,
  checked,
  onToggle,
  onOpen,
  onRestore,
  deletable,
  onDelete,
}: {
  entry: ArchivedEntry
  mode: ArchivedGroupBy
  bucket: ArchivedDateBucket | undefined
  query: string
  hostId: string | null
  now: number
  eager: boolean
  selecting: boolean
  checked: boolean
  onToggle: () => void
  onOpen: () => void
  onRestore: ArchivedAsyncAction
  deletable: boolean
  onDelete: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const near = useNearView(ref, !eager, '.kettu-settings__page')
  const [idle, setIdle] = useState(false)
  useEffect(() => (eager ? undefined : drawWhenIdle(() => setIdle(true))), [eager])

  if (eager || near || idle || selecting || checked) {
    return (
      <FullArchivedRow
        entry={entry}
        mode={mode}
        bucket={bucket}
        query={query}
        hostId={hostId}
        now={now}
        selecting={selecting}
        checked={checked}
        onToggle={onToggle}
        onOpen={onOpen}
        onRestore={onRestore}
        deletable={deletable}
        onDelete={onDelete}
      />
    )
  }

  const when = formatArchivedWhen(entry.archivedAt, mode, bucket, now)
  return (
    <div ref={ref} className="k-ar-row">
      <span className="k-ar-lead">
        <AgentMark agent={entry.agentId} size={16} hostId={hostId} />
      </span>
      <span className="k-ar-title">{entry.title}</span>
      <span className="k-ar-sp" />
      {mode === 'date' && <span className="k-ar-pj">{entry.projectLabel}</span>}
      <span className="k-ar-when k-num">{when}</span>
    </div>
  )
}

function FullArchivedRow({
  entry,
  mode,
  bucket,
  query,
  hostId,
  now,
  selecting,
  checked,
  onToggle,
  onOpen,
  onRestore,
  deletable,
  onDelete,
}: {
  entry: ArchivedEntry
  mode: ArchivedGroupBy
  bucket: ArchivedDateBucket | undefined
  query: string
  hostId: string | null
  now: number
  selecting: boolean
  checked: boolean
  onToggle: () => void
  onOpen: () => void
  onRestore: ArchivedAsyncAction
  deletable: boolean
  onDelete: () => void
}) {
  const { t } = useTranslation('settings')
  const [restoreAction] = useState(createArchivedActionGuard)
  const restoring = useSyncExternalStore(restoreAction.subscribe, restoreAction.isPending)
  const when = formatArchivedWhen(entry.archivedAt, mode, bucket, now)

  const handleRestore = () =>
    restoreAction.run(onRestore, {
      onError: (error) => toast(errorMessage(error)),
    })

  return (
    <div
      className={cn('k-ar-row', selecting && 'is-selecting', checked && 'is-sel')}
      data-archived-row={entry.summary.id}
    >
      {/* Full-row hit target behind interactive controls so clicks open the session read-only (or
          toggle selection while multi-selecting) without nesting interactive elements. */}
      <button
        type="button"
        className="k-ar-hit"
        aria-label={
          selecting
            ? t('archived.toggleRow', { title: entry.title })
            : t('archived.openRow', { title: entry.title })
        }
        onClick={selecting ? onToggle : onOpen}
      />

      <span className="k-ar-lead">
        <span className="k-ar-lead__mark" aria-hidden="true">
          <AgentMark agent={entry.agentId} size={16} hostId={hostId} />
        </span>
        <span className="k-ar-lead__cbx">
          <Checkbox
            checked={checked}
            aria-label={t('archived.selectRow', { title: entry.title })}
            onCheckedChange={onToggle}
          />
        </span>
      </span>

      <span className="k-ar-title" title={entry.title}>
        <Highlight text={entry.title} query={query} />
      </span>

      {entry.summary.bot && (
        <ArchivedBotBadge bot={entry.summary.bot} moved={entry.summary.botMoved} />
      )}

      {entry.parentTitle !== null && (
        <span className="k-ar-sub" title={t('archived.parent', { title: entry.parentTitle })}>
          <Icon icon={ArrowMoveDownRightIcon} size={12} />
          <span className="k-ar-sub__t">
            <Highlight text={entry.parentTitle} query={query} />
          </span>
        </span>
      )}

      {entry.subSessionCount > 0 && (
        <span className="k-ar-kids">
          <Icon icon={ArrowRight01Icon} size={11} />
          {t('archived.subSessions', { count: entry.subSessionCount })}
        </span>
      )}

      <span className="k-ar-sp" />

      {entry.branch !== null && (
        <span className="k-ar-br" title={entry.branch}>
          <Icon icon={GitBranchIcon} size={12} />
          <span className="k-ar-br__t">
            <Highlight text={entry.branch} query={query} />
          </span>
        </span>
      )}

      {mode === 'date' && (
        <span className="k-ar-pj" title={entry.projectLabel}>
          <Highlight text={entry.projectLabel} query={query} />
        </span>
      )}

      <span className="k-ar-when k-num" title={fullTime(entry.archivedAt)}>
        {when}
      </span>

      {!selecting && (
        <span className="k-ar-acts">
          {!entry.summary.botMoved && (
            <SetButton
              size="sm"
              loading={restoring}
              icon={<Icon icon={Undo02Icon} size={13} />}
              onClick={() => void handleRestore()}
            >
              {t('archived.restore')}
            </SetButton>
          )}
          <IconAction
            label={deletable ? t('archived.delete') : t('archived.deleteBotWorkRunning')}
            icon={Delete02Icon}
            danger
            disabled={!deletable || restoring}
            onClick={() => {
              if (!deletable || restoreAction.isPending()) return
              onDelete()
            }}
          />
        </span>
      )}
    </div>
  )
}

/** An archived workflow task: a click opens its page, and Restore puts it back in the sidebar. */
export function ArchivedTaskRow({
  task,
  projectLabel,
  now,
  away,
  eager,
  onRestore,
}: {
  task: TaskSummary
  projectLabel: string
  now: number
  away: boolean
  eager: boolean
  onRestore: ArchivedAsyncAction
}) {
  const { t } = useTranslation('settings')
  const ref = useRef<HTMLDivElement>(null)
  const near = useNearView(ref, !eager, '.kettu-settings__page')
  const [idle, setIdle] = useState(false)
  useEffect(() => (eager ? undefined : drawWhenIdle(() => setIdle(true))), [eager])
  const [restoreAction] = useState(createArchivedActionGuard)
  const restoring = useSyncExternalStore(restoreAction.subscribe, restoreAction.isPending)
  const full = eager || near || idle
  const archivedAt = task.archivedAt ?? task.updatedAt

  const handleRestore = () =>
    restoreAction.run(onRestore, {
      canRun: () => !away,
      onError: (error) => toast(errorMessage(error)),
    })

  return (
    <div ref={ref} className="k-ar-row" data-archived-task={task.id}>
      {full && (
        <button
          type="button"
          className="k-ar-hit"
          aria-label={t('archived.openRow', { title: task.title })}
          onClick={() => openTask(task.id)}
        />
      )}
      <span className="k-ar-lead">
        <TaskRing task={task} size={16} />
      </span>
      <span className="k-ar-title" title={task.title}>
        {task.title}
      </span>
      <span className="k-ar-sp" />
      <span className="k-ar-pj" title={projectLabel}>
        {projectLabel}
      </span>
      <span className="k-ar-when k-num" title={fullTime(archivedAt)}>
        {mediumAgo(archivedAt, now)}
      </span>
      {full && (
        <span className="k-ar-acts">
          <SetButton
            size="sm"
            disabled={away}
            loading={restoring}
            icon={<Icon icon={Undo02Icon} size={13} />}
            onClick={() => void handleRestore()}
          >
            {t('archived.restore')}
          </SetButton>
        </span>
      )}
    </div>
  )
}

function ArchivedBotBadge({
  bot,
  moved = false,
}: {
  bot: NonNullable<ArchivedEntry['summary']['bot']>
  moved?: boolean
}) {
  const { t } = useTranslation(['bots', 'settings'])
  const live = useBotsStore((s) => s.byId[bot.botId])
  const name = live?.name ?? bot.botName ?? (bot.botHandle ? `@${bot.botHandle}` : 'Bot')
  const kind = moved
    ? t('settings:archived.botMoved')
    : bot.role === 'main'
      ? t('sourceShort.main')
      : null
  const hint = moved
    ? t('settings:archived.botMovedHint')
    : bot.botHandle
      ? `@${bot.botHandle}`
      : name
  return (
    <span className="k-ar-kids inline-flex items-center gap-1" title={hint}>
      {live && <BotAvatar avatar={live.avatar} name={live.name} botId={live.id} size={14} />}
      <span>{kind ? `${name} · ${kind}` : name}</span>
    </span>
  )
}
