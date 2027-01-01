import { useEffect, useMemo, useState, type DragEvent, type KeyboardEvent } from 'react'
import {
  Attachment01Icon,
  Cancel01Icon,
  PinIcon,
  Search01Icon,
  SquareArrowExpand01Icon,
  StackStarIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { artifactModifiedAt, type ArtifactSummary } from '@shared/artifacts'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { threadArtifacts, type BoardArtifact } from '@renderer/features/board/board-model'
import {
  ARTIFACT_DRAG_TYPE,
  attachArtifactToDraft,
  toAttachedArtifact,
} from '@renderer/features/session/composer/artifact-attachments'
import { currentComposerTarget } from '@renderer/features/files/mention-lines'
import { newSessionDraftId } from '@renderer/features/session/composer/drafts'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { formatMonthHeading } from '@renderer/features/settings/archived-model'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { buttonAction, buttonData, type PartButton } from '@renderer/features/theme-components/data'
import { opensOnPress } from '@renderer/features/theme-components/opens-on-press'
import { ThemePart } from '@renderer/features/theme-components/theme-part'
import { artifactHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isMac } from '@renderer/lib/platform'
import { shortAgo } from '@renderer/lib/format'
import { pageGlide } from '@renderer/lib/row-glide'
import { useNow } from '@renderer/lib/use-now'
import { endArtifactPick, useArtifactPickStore } from '@renderer/stores/artifact-pick'
import { useArtifactShelfStore } from '@renderer/stores/artifact-shelf'
import { artifactListShown, useArtifactsStore } from '@renderer/stores/artifacts'
import { isAway, useHostsStore, useOtherHosts } from '@renderer/stores/hosts'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { composeInSession } from '@renderer/stores/tab-session'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  isNewSessionNoProjectPanel,
  isNewSessionPanel,
  newSessionPanelHost,
  newSessionPanelPath,
  openArtifact,
  openArtifactTab,
  panelSession,
  useViewStore,
} from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { ArtifactMoreButton } from './artifact-menu'
import { artifactData } from './artifact-data'
import { KIND_ICON } from './kinds'
import { artifactKind, foldForMatch, isUnseen } from './model'
import {
  dayGroups,
  hostGroups,
  LIST_SCOPES,
  scopeArtifacts,
  splitPinned,
  type DayGroup,
  type ListScope,
} from './side-list-model'
import './side-list.css'

const glideRows = pageGlide('.k-al-row', '[data-open], [data-drag]')

const NO_WRITTEN: BoardArtifact[] = []
const NOTHING: ArtifactSummary[] = []
/** From this many rows on, a scope gets a search field. */
const SEARCH_FROM = 9

interface Section {
  key: string
  heading: React.ReactNode
  artifacts: ArtifactSummary[]
  /** Its host is away: its rows are greyed and open only once it is back. */
  away?: { hostId: string }
}

/**
 * The side panel's Artifacts tab: the session's artifacts, or its project's, its computer's or
 * every computer's, one compact row each. A click opens one in the panel's preview tab, a double
 * click keeps it, and a row dragged into a composer becomes a reference; a composer's `+` menu
 * opens it to pick several to attach.
 */
export default function ArtifactsListPane({
  panel,
  projectPath,
}: {
  panel: string
  projectPath: string | null
}) {
  const { t } = useTranslation('artifacts')
  const sessionId = panelSession(panel)
  const summary = useSessionsStore((s) => (sessionId ? s.byId[sessionId] : undefined))
  const hostId = summary
    ? hostOfSession(summary)
    : projectPath !== null
      ? hostOfPath(projectPath)
      : isNewSessionPanel(panel)
        ? newSessionPanelHost(panel)
        : null
  const project = summary?.projectPath ?? newSessionPanelPath(panel) ?? projectPath
  const list = useArtifactsStore((s) => s.list)
  const awayLists = useArtifactsStore((s) => s.awayLists)
  const shelves = useArtifactShelfStore((s) => s.byHost)
  const others = useOtherHosts()
  const hostName = useHostName()
  const shownDoc = useViewStore((s) => s.sideDoc[panel])
  const pick = useArtifactPickStore((s) => (s.pick?.panel === panel ? s.pick : null))
  const [scope, setScope] = useState<ListScope>(
    sessionId ? 'session' : project ? 'project' : 'computer',
  )
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set())
  const [dragging, setDragging] = useState<string | null>(null)
  const now = useNow()

  useEffect(() => {
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [])

  const written = useThreadsStore((s) => {
    const state = sessionId ? s.replicas[sessionId]?.state : undefined
    return state ? threadArtifacts(state) : NO_WRITTEN
  })
  const writtenIds = useMemo(() => new Set(written.map((a) => a.artifactId)), [written])
  const context = useMemo(
    () => ({ sessionId, written: writtenIds, projectPath: project, hostId, hostOf: artifactHost }),
    [sessionId, writtenIds, project, hostId],
  )
  const awayHosts = useMemo(
    () => others.filter((host) => isAway(host.connection) && awayLists[host.id]),
    [others, awayLists],
  )
  const inScope = useMemo(() => {
    if (!list) return NOTHING
    const shown = scopeArtifacts(list, scope, context)
    if (scope !== 'all') return shown
    const away = awayHosts.flatMap((host) => awayLists[host.id] ?? [])
    return [...shown, ...scopeArtifacts(away, 'all', context)]
  }, [list, scope, context, awayHosts, awayLists])
  const projectCount = useMemo(
    () => (list ? scopeArtifacts(list, 'project', context).length : 0),
    [list, context],
  )

  const searching = scope !== 'session' && inScope.length >= SEARCH_FROM
  const wanted = searching ? foldForMatch(query.trim()) : ''
  const matched = wanted
    ? inScope.filter((artifact) => foldForMatch(artifact.title).includes(wanted))
    : inScope

  const dateHeading = (group: DayGroup): string | null =>
    group.bucket === null
      ? null
      : group.bucket.kind === 'month'
        ? formatMonthHeading(group.bucket.year, group.bucket.month, group.bucket.currentYear)
        : t(`sideList.date.${group.bucket.kind}`)

  // A session has few of its own; the longer lists start with what the user pinned.
  const { pinned, rest } =
    scope === 'session'
      ? { pinned: NOTHING, rest: matched }
      : splitPinned(matched, (artifact) => {
          const host = artifactHost(artifact.id)
          return awayHosts.some((other) => other.id === host)
            ? undefined
            : shelves[host ?? '']?.pins[artifact.id]
        })
  const groups: Section[] =
    scope === 'session'
      ? [{ key: 'all', heading: null, artifacts: matched }]
      : scope === 'all'
        ? hostGroups(rest, [null, ...others.map((host) => host.id)], artifactHost).map((group) => {
            const host = others.find((other) => other.id === group.hostId)
            const away = host && isAway(host.connection) ? { hostId: host.id } : undefined
            return {
              key: `host:${group.hostId ?? ''}`,
              away,
              artifacts: group.artifacts,
              heading: (
                <>
                  <span>
                    <LocalOrHostIcon platform={host?.platform} />
                    {hostName(group.hostId)}
                  </span>
                  {away ? (
                    <span className="k-al-gh__off">
                      {host?.lastOnlineAt
                        ? t('sideList.offline', { time: shortAgo(host.lastOnlineAt, now) })
                        : t('sideList.offlineNever')}
                    </span>
                  ) : (
                    <span className="k-al-gh__n">{group.artifacts.length}</span>
                  )}
                </>
              ),
            }
          })
        : dayGroups(rest, now).map((group) => {
            const heading = dateHeading(group)
            return {
              key: group.key,
              heading: heading ? <span>{heading}</span> : null,
              artifacts: group.artifacts,
            }
          })
  const sections: Section[] =
    pinned.length === 0
      ? groups
      : [
          {
            key: 'pinned',
            artifacts: pinned,
            heading: (
              <>
                <span>
                  <Glyph icon={PinIcon} size={14} />
                  {t('page.sections.pinned')}
                </span>
                <span className="k-al-gh__n">{pinned.length}</span>
              </>
            ),
          },
          ...groups,
        ]

  const draft =
    currentComposerTarget(panel)?.draft ??
    sessionId ??
    newSessionDraftId({
      projectPath: newSessionPanelPath(panel) ?? projectPath,
      noProject: isNewSessionNoProjectPanel(panel),
      hostId,
    })
  const reference = (artifact: ArtifactSummary): void => {
    if (composeInSession({ kind: 'artifact', id: artifact.id })) return
    attachArtifactToDraft(draft, toAttachedArtifact(artifact))
  }

  const togglePicked = (id: string): void =>
    setPicked((before) => {
      const next = new Set(before)
      if (!next.delete(id)) next.add(id)
      return next
    })
  const leavePick = (): void => {
    setPicked(new Set())
    endArtifactPick()
  }
  const attachPicked = (): void => {
    if (!pick) return
    for (const artifact of inScope) {
      if (picked.has(artifact.id)) attachArtifactToDraft(pick.draft, toAttachedArtifact(artifact))
    }
    leavePick()
  }

  const onDragStart = (event: DragEvent<HTMLElement>, artifact: ArtifactSummary): void => {
    event.dataTransfer.setData(ARTIFACT_DRAG_TYPE, artifact.id)
    event.dataTransfer.effectAllowed = 'copy'
    const ghost = document.createElement('div')
    ghost.className = 'k-al-ghost'
    const mark = event.currentTarget.querySelector('.k-al-mark')
    if (mark) ghost.append(mark.cloneNode(true))
    const title = document.createElement('span')
    title.textContent = artifact.title
    const version = document.createElement('span')
    version.className = 'k-al-ghost__v'
    version.textContent = `v${artifact.version}`
    ghost.append(title, version)
    document.body.append(ghost)
    event.dataTransfer.setDragImage(ghost, 16, 17)
    // The browser takes its picture of the ghost when this handler returns.
    setTimeout(() => ghost.remove(), 0)
    setDragging(artifact.id)
  }

  const loading = list === null

  return (
    <div className="k-al" data-picking={pick ? '' : undefined}>
      {pick && (
        <div className="k-al-pickbar">
          <span>
            <Glyph icon={Attachment01Icon} size={15} />
            {t('sideList.pick.title')}
          </span>
          <span className="k-al-pickbar__acts">
            <Button variant="ghost" size="sm" onClick={leavePick}>
              {t('sideList.pick.cancel')}
            </Button>
            <Button size="sm" disabled={picked.size === 0} onClick={attachPicked}>
              {picked.size > 0
                ? t('sideList.pick.attach', { count: picked.size })
                : t('sideList.pick.attachNone')}
            </Button>
          </span>
        </div>
      )}
      <div className="k-al-top">
        <SegmentedControl<ListScope>
          aria-label={t('sideList.scopeLabel')}
          variant="tray"
          size="sm"
          fullWidth
          className="k-al-seg"
          value={scope}
          onChange={(next) => {
            setScope(next)
            setQuery('')
          }}
          options={LIST_SCOPES.map((value) => ({ value, label: t(`sideList.scope.${value}`) }))}
        />
      </div>
      {searching && (
        <label className="k-al-search">
          <Glyph icon={Search01Icon} size={14} />
          <input
            type="text"
            value={query}
            placeholder={t('sideList.search')}
            aria-label={t('sideList.search')}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query) {
                event.preventDefault()
                event.stopPropagation()
                setQuery('')
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="k-al-search__clear"
              aria-label={t('page.clearFilter')}
              onClick={() => setQuery('')}
            >
              <Glyph icon={Cancel01Icon} size={12} />
            </button>
          )}
        </label>
      )}
      <div ref={glideRows} className="k-al-list" role="list">
        {loading ? (
          <div className="k-al-loading">
            <Spinner className="size-3.5" />
            {t('sideList.loading')}
          </div>
        ) : inScope.length === 0 ? (
          <div className="k-al-empty">
            <Glyph icon={StackStarIcon} size={22} />
            <b>
              {t(
                `sideList.empty.${
                  scope === 'session' && !sessionId
                    ? 'noSession'
                    : scope === 'project' && !project
                      ? 'noProject'
                      : scope
                }.title`,
              )}
            </b>
            <span>
              {t(
                `sideList.empty.${
                  scope === 'session' && !sessionId
                    ? 'noSession'
                    : scope === 'project' && !project
                      ? 'noProject'
                      : scope
                }.body`,
              )}
            </span>
            {scope === 'session' && projectCount > 0 && (
              <button type="button" className="k-al-empty__go" onClick={() => setScope('project')}>
                {t('sideList.showProject', { count: projectCount })}
              </button>
            )}
          </div>
        ) : matched.length === 0 ? (
          <div className="k-al-loading">{t('sideList.noMatch', { query: query.trim() })}</div>
        ) : (
          sections.map((section) => (
            <div key={section.key} role="group" className="k-al-group">
              {section.heading && <div className="k-al-gh">{section.heading}</div>}
              {section.artifacts.map((artifact) => {
                const away = section.away
                const pickable = !!pick && !away && artifactHost(artifact.id) === pick.hostId
                return (
                  <ArtifactRow
                    key={artifact.id}
                    artifact={artifact}
                    now={now}
                    open={shownDoc === `artifact:${artifact.id}`}
                    dim={!!away || (!!pick && !pickable)}
                    dragging={dragging === artifact.id}
                    picking={!!pick}
                    picked={picked.has(artifact.id)}
                    onPick={pickable ? () => togglePicked(artifact.id) : undefined}
                    onOpen={(keep) => {
                      if (away) {
                        toast(t('sideList.waitsForHost', { host: hostName(away.hostId) }))
                        return
                      }
                      openArtifactTab(panel, artifact.id, { preview: !keep, fromPanel: true })
                      if (!keep) keepOnSecondClick(panel, artifact.id)
                    }}
                    onOpenMain={() => openArtifact(artifact.id)}
                    onReference={() => reference(artifact)}
                    onDragStart={away ? undefined : (event) => onDragStart(event, artifact)}
                    onDragEnd={() => setDragging(null)}
                    inSession={!!sessionId && artifact.sessionId === sessionId}
                  />
                )
              })}
            </div>
          ))
        )}
      </div>
    </div>
  )
}

/**
 * The first click shows the preview tab in the list's place, so the second click of a double
 * click lands on the viewer; it still keeps the tab, as a double click on a file does.
 */
function keepOnSecondClick(panel: string, id: string): void {
  const keep = (): void => openArtifactTab(panel, id, { fromPanel: true })
  document.addEventListener('dblclick', keep, { once: true, capture: true })
  setTimeout(() => document.removeEventListener('dblclick', keep, { capture: true }), 600)
}

/** This computer's own mark, or another host's system logo. */
function LocalOrHostIcon({ platform }: { platform?: string }) {
  const own = useHostsStore((s) => s.status?.self?.platform)
  return (
    <HostIcon
      platform={platform ?? own ?? (isMac ? 'darwin' : 'linux')}
      className="size-[13px] shrink-0"
    />
  )
}

function ArtifactRow({
  artifact,
  now,
  open,
  dim,
  dragging,
  picking,
  picked,
  onPick,
  onOpen,
  onOpenMain,
  onReference,
  onDragStart,
  onDragEnd,
  inSession,
}: {
  artifact: ArtifactSummary
  now: number
  open: boolean
  dim: boolean
  dragging: boolean
  picking: boolean
  picked: boolean
  onPick?: () => void
  onOpen: (keep: boolean) => void
  onOpenMain: () => void
  onReference: () => void
  onDragStart?: (event: DragEvent<HTMLElement>) => void
  onDragEnd: () => void
  inSession: boolean
}) {
  const { t } = useTranslation('artifacts')
  const kind = artifactKind(artifact)
  const modifiedAt = artifactModifiedAt(artifact)
  const writing = artifact.editing.length > 0
  const unseen = isUnseen(artifact)
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter') {
      event.preventDefault()
      if (picking) onPick?.()
      else onOpen(event.shiftKey)
    } else if (event.key === ' ' && picking) {
      event.preventDefault()
      onPick?.()
    }
  }
  const checkbox = (
    <Checkbox
      checked={picked}
      disabled={!onPick}
      tabIndex={-1}
      aria-label={artifact.title}
      onClick={(event) => event.stopPropagation()}
      onCheckedChange={() => onPick?.()}
    />
  )
  const mark = (
    <span className="k-al-mark" data-kind={kind}>
      <Glyph icon={KIND_ICON[kind]} size={12} />
    </span>
  )
  const more = (
    <span onDoubleClick={(event) => event.stopPropagation()}>
      <ArtifactMoreButton
        pane
        target={{
          id: artifact.id,
          title: artifact.title,
          version: artifact.version,
          latest: true,
          versions: artifact.version,
          files: artifact.files,
          sessionId: artifact.sessionId,
          kind: artifactKind(artifact),
          project: artifact.project,
          scratch: artifact.scratch,
          deletedAt: artifact.deletedAt,
          type: artifact.type,
        }}
        inSession={inSession}
        onReference={onReference}
        onOpen={() => onOpen(true)}
        onVersionHistory={() => openArtifact(artifact.id, { history: true })}
      />
    </span>
  )
  const buttons: PartButton[] =
    picking || dim ? [] : [{ id: 'main', label: t('sideList.openInMain'), run: onOpenMain }]
  return (
    <ThemePart
      id="artifacts.card"
      draw={() => ({
        data: artifactData({
          place: 'panel',
          title: artifact.title,
          kind,
          kindName: t(`page.kinds.${kind}`),
          version: artifact.version,
          versionText: t('card.version', { version: artifact.version }),
          facts: [t('card.version', { version: artifact.version })],
          time: modifiedAt !== null ? shortAgo(modifiedAt, now) : null,
          unseen: unseen && !writing,
          writing,
          writingText: writing ? t('sideList.writing') : null,
          open,
          choosing: picking,
          chosen: picked,
          off: dim,
          buttons: buttons.map(buttonData),
        }),
        actionOf: buttonAction(buttons),
        parts: {
          check: picking ? checkbox : null,
          picture: null,
          icon: mark,
          agent: null,
          changes: null,
          dots: writing ? <TurnDots phase="working" /> : null,
          menu: picking || dim ? null : more,
        },
        root: {
          render: (
            <div
              {...opensOnPress(
                (event) =>
                  picking ? onPick?.() : onOpen(event.type === 'keydown' && event.shiftKey),
                'listitem',
              )}
              data-dim={dim || undefined}
              data-drag={dragging || undefined}
              draggable={!!onDragStart && !picking}
              onDragStart={onDragStart}
              onDragEnd={onDragEnd}
            />
          ),
        },
      })}
    >
      <div
        role="listitem"
        tabIndex={0}
        className="k-al-row"
        data-open={open || undefined}
        data-dim={dim || undefined}
        data-drag={dragging || undefined}
        data-picking={picking || undefined}
        draggable={!!onDragStart && !picking}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onClick={() => (picking ? onPick?.() : onOpen(false))}
        onKeyDown={onKeyDown}
      >
        {picking && checkbox}
        {mark}
        <span className="k-al-title">{artifact.title}</span>
        {writing ? (
          <span className="k-al-meta k-al-meta--w">
            <TurnDots phase="working" />
            {t('sideList.writing')}
          </span>
        ) : (
          <>
            {unseen && <span className="k-al-unseen" aria-label={t('page.statuses.updated')} />}
            <span className="k-al-meta">
              {modifiedAt !== null
                ? t('sideList.meta', {
                    version: artifact.version,
                    time: shortAgo(modifiedAt, now),
                  })
                : t('card.version', { version: artifact.version })}
            </span>
          </>
        )}
        {!picking && !dim && (
          <span className="k-al-acts" onClick={(event) => event.stopPropagation()}>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="kp-tool"
                    aria-label={t('sideList.openInMain')}
                    onClick={onOpenMain}
                    onDoubleClick={(event) => event.stopPropagation()}
                  />
                }
              >
                <Glyph icon={SquareArrowExpand01Icon} size={15} />
              </TooltipTrigger>
              <TooltipContent>{t('sideList.openInMain')}</TooltipContent>
            </Tooltip>
            {more}
          </span>
        )}
      </div>
    </ThemePart>
  )
}
